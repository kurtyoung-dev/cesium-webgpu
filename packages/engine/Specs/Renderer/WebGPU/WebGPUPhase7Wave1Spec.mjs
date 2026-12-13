/**
 * Pure-Node verification of Phase 7 Wave 1 WebGPU visual & perf fixes:
 *   1. WebGPUPrimitiveCommands: resolves batch-table `offset` attributes, bakes
 *      per-vertex `applyOffset` weights into FP64 RTE positions, and rebuilds the
 *      vertex buffer when dynamic offsets change.
 *   2. Primitive.js: marks `_batchTableMutated = true` on `offset`/`color`/`show`
 *      instance attribute mutation and rebuilds alternate-renderer commands.
 *   3. EntityCluster.js: gates `clusterWithGrid` on
 *      `points.length >= GPU_CLUSTER_MIN_POINTS` (2048) for exact billboard/label
 *      bounding-box parity on small/medium clusters.
 *
 * Run: node --test packages/engine/Specs/Renderer/WebGPU/WebGPUPhase7Wave1Spec.mjs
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
const DATASOURCES_DIR = resolve(ENGINE_SOURCE, "DataSources");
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

function createFakeDevice() {
  const vertexBuffersCreated = [];
  const syncPipelines = [];
  const asyncRequests = [];
  return {
    vertexBuffersCreated,
    syncPipelines,
    asyncRequests,
    queue: { writeBuffer() {} },
    createBuffer(desc) {
      return { desc, destroy() {} };
    },
    createBindGroupLayout(desc) {
      return { desc };
    },
    createPipelineLayout(desc) {
      return { desc };
    },
    createBindGroup(desc) {
      return { desc };
    },
    createShaderModule(desc) {
      return { desc };
    },
    createRenderPipeline(desc) {
      const p = { kind: "sync-pipeline", desc };
      syncPipelines.push(p);
      return p;
    },
  };
}

function loadPrimitiveCommands() {
  const pcPath = resolve(WEBGPU_DIR, "WebGPUPrimitiveCommands.ts");
  return bundle({
    path: pcPath,
    source: lf(readFileSync(pcPath, "utf8")),
    real: [
      "AttributeCompression",
      "BoundingRectangle",
      "Cartesian2",
      "Cartesian3",
      "ComponentDatatype",
      "defined",
      "DeveloperError",
      "EncodedCartesian3",
      "GeometryAttribute",
      "Matrix3",
      "Matrix4",
      "PrimitiveType",
    ],
    realDir: CORE_PKG_DIR,
    stubSources: {
      "../Pass.js": "export default { OPAQUE: 4, TRANSLUCENT: 6 };",
      "../../Scene/SceneMode.js": "export default { SCENE3D: 3 };",
      "../../Scene/ShadowMode.js": "export default { ENABLED: 1 };",
      "./WebGPUBuffer.js": `
        export default {
          createVertexBuffer(device, data, label) {
            const copy = new Float32Array(data);
            device.vertexBuffersCreated.push({ label, data: copy });
            return { label, data: copy, size: copy.byteLength, destroy() {} };
          },
          createIndexBuffer(_device, data, label) {
            return { label, size: data.byteLength, destroy() {} };
          },
        };
      `,
      "./WebGPUDrawCommand.js":
        "export default class WebGPUDrawCommand { constructor(o) { Object.assign(this, o); } }",
      "./WebGPUDepthConfig.js":
        "export const resolveSceneDepthStencil = (_d, ds) => ds;",
      "./WebGPUBindGroupLayoutHelpers.js": `
        export const Stage = { VERTEX: 1, FRAGMENT: 2, VERTEX_FRAGMENT: 3 };
        export const sampler = () => ({});
        export const texture = () => ({});
        export const uniformBuffer = () => ({});
      `,
      "./WebGPUPrimitivePipelineCache.js": `
        export const getCachedPrimitiveBGL = (d, label, entries) => d.createBindGroupLayout({ label, entries });
        export const getCachedPrimitivePipelineLayout = (d, _bgls, label) => d.createPipelineLayout({ label });
        export const getCachedPrimitiveRenderPipeline = (d, desc) => d.createRenderPipeline(desc);
        export const getCachedPrimitiveShaderModule = (d, code, label) => ({ module: d.createShaderModule({ label, code }) });
      `,
      "./WebGPUTexture.js": "export class WebGPUTexture {}",
      "./WebGPUPrimitiveShaders.js": `
        export const selectWebGPUShader = () => ({ type: "basic", code: "" });
        export const getVertexLayoutForShader = () => ({ floatsPerVertex: 10, stride: 40, layout: {} });
        export const getPolylineAppearanceVertexLayout = () => ({ floatsPerVertex: 42, stride: 168, layout: {} });
        export const selectPolylineMaterialShader = () => ({ type: "PolylineColor", code: "", needsTexture: false });
        export const getPolylineMaterialVertexLayout = () => ({ floatsPerVertex: 40, stride: 160, layout: {} });
        export const getShaderSource = () => "";
        export const getPickShaderForType = () => "";
        export const isPhongShader = () => false;
        export const isTexturedShader = () => false;
        export const selectMaterialShader = () => ({ type: "flat", code: "" });
        export const getMaterialVertexLayout = () => ({ floatsPerVertex: 8, stride: 32, layout: {} });
        export const getMaterialPickShaderForType = () => "";
        export const isMaterialLitShader = () => false;
        export const isPBRShader = () => false;
      `,
      "./WebGPUPipelineCache.js": "export default {};",
      "./WebGPUShaderModule.js": "export default { create: () => ({}) };",
      "./WebGPUShaderDefines.js":
        "export const ShaderDefine = { LOG_DEPTH: 1 };",
      "./WebGPUShaderPreprocessor.js": "export const preprocess = (s) => s;",
      "./WebGPULogDepth.js": `
        export const isWebGPULogDepthActive = () => false;
        export const isWebGPUPickLogDepthActive = () => false;
      `,
      "./WebGPUMaterialUploadState.js": `
        export const createMaterialUploadState = () => ({});
        export const uploadMaterialUniformBuffer = () => {};
      `,
      "./WebGPUPrimitivePickShaders.js":
        "export const createColorPickShaderWGSL = () => '';",
      "./WebGPUEffectsBindGroup.js": `
        export const getEffectsBindGroupLayout = () => ({});
        export const getPlaceholderEffects = () => ({ bindGroup: {} });
        export const createEffectsBindGroup = () => ({});
      `,
      "./WebGPUModelMatrixUtils.js":
        "export const writeModelMatrixColumns = () => {};",
      "./RenderStateToPipelineVariant.js": `
        export const renderStateToBlendState = () => undefined;
        export const applyPerEncoderState = () => {};
      `,
      "./WebGPUPrimitiveMaterialShared.js": `
        export const buildPolylineVertexData = () => new Float32Array(0);
        export const ensureMaterialTextureBindGroup = () => {};
      `,
      "./WebGPUPrimitiveMaterialTextureSource.js": `
        export const areMaterialTextureSlotsBound = () => true;
        export const chooseMaterialTextureSlots = () => [];
        export const recordMaterialTextureSlotsBound = () => {};
        export const releaseCreatedMaterialTexture = () => {};
      `,
      "./WebGPUPrimitiveCameraQuaternion.js":
        "export const writeNormalizedInverseViewQuaternion = () => {};",
      "./WebGPUPrimitiveWaterMrt.js":
        "export const resolveMaterialWaterMrtConfig = () => ({});",
      "./WebGPUSceneFBTargetHelpers.js": `
        export const isSceneFBMrtMode = () => false;
        export const makeSceneFBTargets = (fmt) => [{ format: fmt }];
      `,
      "../../Shaders/WebGPU/Primitive/PrimitiveDepthFailColor.js":
        'export default "";',
      "./WebGPUClusteredLightingBGL.js":
        "export const substituteClusteredLightingGroup = (s) => s;",
      "../../Shaders/WebGPU/chunks/structs/ClusteredLighting.js":
        'export default "";',
      "./WebGPUPrimitiveShadowCast.js": `
        export const configurePrimitiveShadowCastCommand = () => {};
        export const updatePrimitiveShadowCastCommand = () => {};
      `,
      "./WebGPUPrimitivePolylinePick.js": `
        export const createPolylinePickCommand = () => ({});
        export const ensurePolylinePickPipeline = () => {};
        export const getProjectedPositionOffset = () => 24;
        export const getVertexBatchIds = (attrs) => attrs?.batchId?.values ?? null;
        export const isPolylinePickable = () => false;
        export const packPolylinePickVertices = (v) => v;
        export const resolveInstanceColors = () => undefined;
      `,
    },
  });
}

// ---------------------------------------------------------------------------
// Test 1: WebGPUPrimitiveCommands batch-table offset + applyOffset + rebuild
// ---------------------------------------------------------------------------

test("WebGPUPrimitiveCommands bakes batch-table offset using applyOffset weight and rebuilds VB on change", async () => {
  const { resolveInstanceOffsets, createWebGPUCommands } =
    await loadPrimitiveCommands();

  const identityMat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  let currentOffset = [0, 0, 0];
  const primitive = {
    modelMatrix: identityMat4,
    _numberOfInstances: 1,
    _batchTableAttributeIndices: { offset: 0 },
    _batchTable: {
      getBatchedAttribute(instanceIndex, attrIdx) {
        assert.equal(instanceIndex, 0);
        assert.equal(attrIdx, 0);
        return {
          x: currentOffset[0],
          y: currentOffset[1],
          z: currentOffset[2],
        };
      },
    },
    _webgpuGeometryData: [
      {
        primitiveType: 4,
        attributes: {
          position3DHigh: {
            componentsPerAttribute: 3,
            values: new Float32Array([6378137, 0, 0, 6378137, 0, 0]),
          },
          position3DLow: {
            componentsPerAttribute: 3,
            values: new Float32Array([0, 0, 0, 0, 0, 0]),
          },
          batchId: {
            componentsPerAttribute: 1,
            values: new Float32Array([0, 0]),
          },
          // Vertex 0 applies the offset (extruded top), vertex 1 leaves it 0 (bottom)
          applyOffset: {
            componentsPerAttribute: 1,
            values: new Float32Array([1, 0]),
          },
        },
        indices: new Uint16Array([0, 1, 0]),
      },
    ],
  };

  assert.equal(resolveInstanceOffsets(primitive).hasNonZero, false);

  const device = createFakeDevice();
  const frameState = {
    mode: 3,
    camera: {
      positionWC: { x: 0, y: 0, z: 0 },
    },
    context: {
      device,
      scenePipelineFormat: "bgra8unorm",
      uniformState: {
        view: identityMat4,
        inverseView: identityMat4,
        viewProjection: identityMat4,
        modelView: identityMat4,
        projection: identityMat4,
        encodedCameraPositionMCHigh: { x: 0, y: 0, z: 0 },
        encodedCameraPositionMCLow: { x: 0, y: 0, z: 0 },
        viewport: { width: 1280, height: 720 },
      },
    },
  };

  // Frame 1: zero offset -> VB uses base position
  createWebGPUCommands(
    primitive,
    { flat: true },
    undefined,
    false,
    false,
    [],
    [],
    frameState,
  );
  assert.equal(device.vertexBuffersCreated.length, 1);
  assert.equal(device.vertexBuffersCreated[0].data[0], 6378137);

  // Frame 2: terrain height resolves -> offset becomes (+1500, +250, -50)
  currentOffset = [1500, 250, -50];
  const offInfo = resolveInstanceOffsets(primitive);
  assert.equal(offInfo.hasNonZero, true);
  assert.notEqual(offInfo.signature, "");

  createWebGPUCommands(
    primitive,
    { flat: true },
    undefined,
    false,
    false,
    [],
    [],
    frameState,
  );
  assert.equal(
    device.vertexBuffersCreated.length,
    2,
    "Changing batch-table offset must invalidate and rebuild vertex buffer",
  );
  const rebuilt = device.vertexBuffersCreated[1].data;
  // Vertex 0 (applyOffset = 1): posHigh + posLow == (6379637, 250, -50)
  assert.ok(
    Math.abs(rebuilt[0] + rebuilt[3] - 6379637) < 1e-4,
    "Vertex with applyOffset=1 must include full FP64 X offset",
  );
  assert.ok(
    Math.abs(rebuilt[1] + rebuilt[4] - 250) < 1e-4,
    "Vertex with applyOffset=1 must include Y offset",
  );
  assert.ok(
    Math.abs(rebuilt[2] + rebuilt[5] - -50) < 1e-4,
    "Vertex with applyOffset=1 must include Z offset",
  );
  // Vertex 1 (applyOffset = 0, stride 10): untouched base position
  assert.equal(rebuilt[10] + rebuilt[13], 6378137);
  assert.equal(rebuilt[11] + rebuilt[14], 0);
  assert.equal(rebuilt[12] + rebuilt[15], 0);
});

// ---------------------------------------------------------------------------
// Test 2: Primitive.js _batchTableMutated wiring
// ---------------------------------------------------------------------------

test("Primitive.js tracks _batchTableMutated on offset/color/show setters and triggers alternate-renderer rebuild", () => {
  const src = lf(readFileSync(resolve(SCENE_DIR, "Primitive.js"), "utf8"));
  assert.match(src, /this\._batchTableMutated\s*=\s*false;/);
  assert.match(
    src,
    /hasAlternateRenderer[\s\S]*this\._batchTableMutated/,
    "needsCommands must rebuild when _batchTableMutated is true under alternate renderer",
  );
  assert.match(
    src,
    /if\s*\(name\s*===\s*"offset"\)\s*\{[\s\S]*primitive\._batchTableMutated\s*=\s*true;[\s\S]*\}\s*else\s*if\s*\(name\s*===\s*"color"\s*\|\|\s*name\s*===\s*"show"\)\s*\{[\s\S]*primitive\._batchTableMutated\s*=\s*true;/,
    "createSetFunction must flag _batchTableMutated for offset, color, and show",
  );
});

// ---------------------------------------------------------------------------
// Test 3: EntityCluster.js threshold for GPU cluster grid
// ---------------------------------------------------------------------------

test("EntityCluster.js gates GPU grid clustering at GPU_CLUSTER_MIN_POINTS = 2048", () => {
  const src = lf(
    readFileSync(resolve(DATASOURCES_DIR, "EntityCluster.js"), "utf8"),
  );
  assert.match(src, /const\s+GPU_CLUSTER_MIN_POINTS\s*=\s*2048;/);
  assert.match(
    src,
    /if\s*\(gpuAvailable\s*&&\s*points\.length\s*>=\s*GPU_CLUSTER_MIN_POINTS\)/,
    "Small/medium clusters must use the CPU KDBush path for WebGL bounding-box parity",
  );
});
