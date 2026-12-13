/**
 * Pure-Node verification of Phase 7 Wave 2 WebGPU optimizations:
 *   1. WebGPUContext.ts: startup latent warmup enqueues only a single
 *      DepthResolveMSAA pipeline matching the device's active depth-resolve format.
 *   2. WebGPUModelVariantStateAndGetters.ts: shares derived Model pipelines
 *      (pick, velocity, classification, capture, silhouette, depth-write) across
 *      distinct hosts sharing `(shaderModule, pipelineLayout, stateKey)`, while
 *      never aliasing across differing formats, sampleCounts, modules, or layouts.
 *   3. PrimitiveGeometryHelpers.js: preserves `_compressedAttributesMeta` on
 *      `_webgpuGeometryData` entries for lossless compressed-attribute decode.
 *
 * Run: node --test packages/engine/Specs/Renderer/WebGPU/WebGPUPhase7Wave2Spec.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { bundle } from "../../../../../Tools/visual-regression/lib/engine-stub-bundler.mjs";
import { enableEngineTsResolution } from "../../../../../Tools/visual-regression/lib/engine-ts-resolver.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../../../..");
const ENGINE_SOURCE = resolve(HERE, "../../../Source");
const WEBGPU_DIR = resolve(ENGINE_SOURCE, "Renderer/WebGPU");
const SCENE_DIR = resolve(ENGINE_SOURCE, "Scene");
const CORE_PKG_DIR = resolve(REPO_ROOT, "packages/core");

const lf = (text) => text.split("\r\n").join("\n");

globalThis.GPUShaderStage ??= { VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 };

enableEngineTsResolution();

// ---------------------------------------------------------------------------
// Test 1: WebGPUContext enqueues a single active-format DepthResolveMSAA warmup
// ---------------------------------------------------------------------------

test("WebGPUContext warms only a single active-format DepthResolveMSAA pipeline", () => {
  const ctxSrc = lf(
    readFileSync(resolve(WEBGPU_DIR, "WebGPUContext.ts"), "utf8"),
  );
  const queuedMatches =
    ctxSrc.match(/key:\s*`warmup\|DepthResolveMSAA\|/g) ?? [];
  assert.equal(
    queuedMatches.length,
    1,
    "WebGPUContext must enqueue only the single active DepthResolveMSAA warmup format",
  );
  assert.doesNotMatch(
    ctxSrc,
    /key:\s*["']warmup\|DepthResolveMSAA\|r16float["']/,
    "Unconditional r16float DepthResolveMSAA warmup must be removed",
  );
  assert.doesNotMatch(
    ctxSrc,
    /key:\s*["']warmup\|DepthResolveMSAA\|r32float["']/,
    "Unconditional r32float DepthResolveMSAA warmup must be removed",
  );
  assert.match(
    ctxSrc,
    /getSceneDepthFormat\(device\)/,
    "Active depth config must determine DepthResolveMSAA warmup format",
  );
  assert.match(
    ctxSrc,
    /isDeviceReverseZ\(device\)\s*===\s*true\s*\?\s*"r32float"\s*:\s*"r16float"/,
    "Reverse-Z or float32 depth must select r32float, otherwise r16float",
  );
});

// ---------------------------------------------------------------------------
// Test 2: Derived Model pipelines are shared across distinct Model instances
// ---------------------------------------------------------------------------

test("WebGPUModelVariantStateAndGetters shares derived pipelines across hosts and respects isolation axes", async () => {
  const created = [];
  const nextPipe = (kind, extra = "") => {
    const p = { kind, extra, id: created.length };
    created.push(p);
    return p;
  };

  globalThis.__wave2Created = created;
  globalThis.__wave2NextPipe = nextPipe;

  const targetPath = resolve(
    WEBGPU_DIR,
    "WebGPUModelVariantStateAndGetters.ts",
  );
  const mod = await bundle({
    path: targetPath,
    source: lf(readFileSync(targetPath, "utf8")),
    real: [],
    realDir: CORE_PKG_DIR,
    stubSources: {
      "./WebGPUModelDerivedPipelineBuilders.js": `
        export const clampToPickFormat = (f) => f;
        export const createCapturePipeline = (_d, _m, _l, fmt) => globalThis.__wave2NextPipe("capture", fmt);
        export const createClassificationPipeline = () => globalThis.__wave2NextPipe("classification");
        export const createPickHoverPipeline = () => globalThis.__wave2NextPipe("pickHover");
        export const createPickMetadataPipeline = () => globalThis.__wave2NextPipe("pickMeta");
        export const createPickPipeline = () => globalThis.__wave2NextPipe("pick");
        export const createPickPrecisePass1Pipeline = () => globalThis.__wave2NextPipe("pickP1");
        export const createPickPrecisePass2Pipeline = () => globalThis.__wave2NextPipe("pickP2");
        export const createVelocityPipeline = () => globalThis.__wave2NextPipe("velocity");
      `,
      "./WebGPUModelMaterialBGLAndSamplers.js": `
        export const computeKey = (a, ds, md) => \`\${a}_\${ds ? 1 : 0}_\${md}\`;
        export const topologyVariantKey = (k, t) => \`\${k}_\${t}\`;
      `,
      "./WebGPUModelVertexAndColorBuilders.js": `
        export const ALPHA_BLEND = 2;
        export const createPipeline = () => globalThis.__wave2NextPipe("depthWrite");
        export const createSilhouetteColorPipeline = () => globalThis.__wave2NextPipe("silColor");
        export const createSilhouetteModelPipeline = () => globalThis.__wave2NextPipe("silModel");
      `,
      "./WebGPUShaderDefines.js": `
        export const ShaderDefine = {
          MODEL_HAS_TEXCOORD_1: 1 << 4,
          MODEL_HAS_FEATURE_ID_0: 1 << 5,
          METADATA_PICKING_ENABLED: 1 << 10,
          CAPTURE_MODE: 1 << 11,
        };
        export const ShaderDefineExt2 = {
          MODEL_HAS_VELOCITY: 1 << 1,
        };
      `,
    },
  });

  const sharedModuleA = { tag: "modA" };
  const sharedModuleB = { tag: "modB" };
  const sharedLayoutA = { tag: "layoutA" };
  const sharedLayoutB = { tag: "layoutB" };

  function makeHost({
    module = sharedModuleA,
    layout = sharedLayoutA,
    depthFormat = "depth24plus-stencil8",
    sampleCount = 4,
  } = {}) {
    return {
      _device: {
        pushErrorScope() {},
        popErrorScope: async () => null,
      },
      _presentationFormat: "bgra8unorm",
      _pickFormat: "rgba8unorm",
      _depthFormat: depthFormat,
      _sampleCount: sampleCount,
      _sceneFormatGeneration: 1,
      _lifecycleEpoch: 1,
      _errorSwapGeneration: 0,
      _pipelines: new Map(),
      _pendingColorPipelines: new Map(),
      _pickPipelines: new Map(),
      _snapPipelines: new Map(),
      _depthWritePipelines: new Map(),
      _velocityPipelines: new Map(),
      _classificationPipelines: new Map(),
      _silhouetteModelPipelines: new Map(),
      _silhouetteColorPipelines: new Map(),
      _pickHoverPipelines: new Map(),
      _pickPrecisePass1Pipelines: new Map(),
      _pickPrecisePass2Pipelines: new Map(),
      _capturePipelines: new Map(),
      _pickMetadataPipelines: new Map(),
      _primitiveTopology: "triangle-list",
      _metadataPickClassHash: 0,
      _logDepthEnabled: true,
      _pickLogDepthEnabled: true,
      _splitEnabled: false,
      _modelColorEnabled: false,
      _silhouetteEnabled: false,
      _waterSceneVolumeEnabled: false,
      _allowClipping: false,
      _allowBatchDiscard: false,
      _shaderModule_basic: null,
      _shaderModule: null,
      _normalizeMaterialDefines: (md) => md | 0,
      _metadataSlotMode: () => 0,
      _metadataVariantKey: (k) => k,
      _getOrCreateShaderModule: () => module,
      _getOrCreatePipelineLayout: () => layout,
      _getOrCreateErrorPipeline: () => ({ kind: "error" }),
      _packNormalsTangents: () => true,
      getPickPipeline(a, ds, md, ff) {
        return mod.getPickVariantPipeline.call(this, a, ds, md, () => {}, ff);
      },
    };
  }

  const host1 = makeHost();
  const host2 = makeHost();

  const p1 = mod.getPickVariantPipeline.call(host1, 0, false, 0, () => {});
  const p2 = mod.getPickVariantPipeline.call(host2, 0, false, 0, () => {});
  assert.equal(p1, p2, "Identical pick variant must reuse shared PSO");
  assert.equal(created.length, 1);

  const v1 = mod.getVelocityVariantPipeline.call(host1, 0, false, 0);
  const v2 = mod.getVelocityVariantPipeline.call(host2, 0, false, 0);
  assert.equal(v1, v2, "Identical velocity variant must reuse shared PSO");
  assert.equal(created.length, 2);

  // Axis isolation checks: different sampleCount, depthFormat, shaderModule, or layout must miss
  const hostDiffSamples = makeHost({ sampleCount: 1 });
  const vDiffSamples = mod.getVelocityVariantPipeline.call(
    hostDiffSamples,
    0,
    false,
    0,
  );
  assert.notEqual(
    vDiffSamples,
    v1,
    "Different MSAA sampleCount must not alias",
  );
  assert.equal(created.length, 3);

  const hostDiffDepth = makeHost({ depthFormat: "depth32float-stencil8" });
  const pDiffDepth = mod.getPickVariantPipeline.call(
    hostDiffDepth,
    0,
    false,
    0,
    () => {},
  );
  assert.notEqual(pDiffDepth, p1, "Different depthFormat must not alias");
  assert.equal(created.length, 4);

  const hostDiffMod = makeHost({ module: sharedModuleB });
  const pDiffMod = mod.getPickVariantPipeline.call(
    hostDiffMod,
    0,
    false,
    0,
    () => {},
  );
  assert.notEqual(pDiffMod, p1, "Different shaderModule must not alias");
  assert.equal(created.length, 5);

  const hostDiffLayout = makeHost({ layout: sharedLayoutB });
  const pDiffLayout = mod.getPickVariantPipeline.call(
    hostDiffLayout,
    0,
    false,
    0,
    () => {},
  );
  assert.notEqual(pDiffLayout, p1, "Different pipelineLayout must not alias");
  assert.equal(created.length, 6);

  delete globalThis.__wave2Created;
  delete globalThis.__wave2NextPipe;
});

// ---------------------------------------------------------------------------
// Test 3: PrimitiveGeometryHelpers preserves _compressedAttributesMeta
// ---------------------------------------------------------------------------

test("PrimitiveGeometryHelpers preserves _compressedAttributesMeta on _webgpuGeometryData", async () => {
  const helperPath = resolve(SCENE_DIR, "PrimitiveGeometryHelpers.js");
  const mod = await bundle({
    path: helperPath,
    source: lf(readFileSync(helperPath, "utf8")),
    real: [
      "BoundingSphere",
      "Cartesian2",
      "Cartesian3",
      "Cartesian4",
      "Cartographic",
      "Color",
      "ComponentDatatype",
      "defined",
      "DeveloperError",
      "EncodedCartesian3",
      "Geometry",
      "GeometryAttribute",
      "GeometryAttributes",
      "GeometryOffsetAttribute",
      "Intersect",
      "Matrix4",
      "Plane",
      "subdivideArray",
    ],
    realDir: CORE_PKG_DIR,
    stubSources: {
      "../Core/FeatureDetection.js": "export default {};",
      "../Core/TaskProcessor.js": "export default class TaskProcessor {};",
      "../Renderer/BufferUsage.js": "export default { STATIC_DRAW: 0x88E4 };",
      "../Renderer/VertexArray.js":
        "export default { fromGeometry: () => ({ id: 'va' }) };",
      "../Renderer/FeatureRendererKey.js":
        "export default { PRIMITIVE: 'PRIMITIVE' };",
      "./BatchTable.js": "export default class BatchTable {};",
      "./PrimitivePipeline.js": "export default {};",
      "./PrimitiveState.js": "export default { COMPLETE: 3, FAILED: 4 };",
      "./PrimitiveCommandHelpers.js":
        "export const updateBoundingVolumes = () => {};",
    },
  });

  const meta = {
    hasNormal: true,
    hasSt: false,
    hasTangent: false,
    hasBitangent: false,
  };
  const primitive = {
    _attributeLocations: { compressedAttributes: 0 },
    _geometries: [
      {
        primitiveType: 4,
        _compressedAttributesMeta: meta,
        attributes: {
          compressedAttributes: {
            values: new Float32Array([0, 0]),
            componentsPerAttribute: 2,
            componentDatatype: 5126,
            normalize: false,
          },
        },
        indices: new Uint16Array([0, 1, 0]),
      },
    ],
    _interleave: false,
    _batchTable: null,
    _boundingSpheres: [],
    _boundingSphereWC: [],
    _boundingSphereCV: [],
    _boundingSphere2D: [],
    _boundingSphereMorph: [],
  };

  mod.createVertexArray(primitive, {
    scene3DOnly: true,
    afterRender: [],
    context: {
      getFeatureRenderer: (k) => (k === "PRIMITIVE" ? {} : null),
    },
  });

  assert.equal(primitive._webgpuGeometryData.length, 1);
  assert.deepEqual(
    primitive._webgpuGeometryData[0]._compressedAttributesMeta,
    meta,
    "_webgpuGeometryData must retain _compressedAttributesMeta so WebGPUPrimitiveCommands avoids inference warning",
  );
});
