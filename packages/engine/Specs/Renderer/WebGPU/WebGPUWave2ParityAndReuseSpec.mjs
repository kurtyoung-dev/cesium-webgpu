/**
 * Pure-Node verification of Phase 4 Wave 2 WebGPU fixes:
 *   1. QuadtreePrimitive.render skips medium-queue reload for CULLED_BUT_NEEDED
 *      tiles whose terrain state is READY and that draw from the mesh (no
 *      vertex array), whichever backend the context is, and keeps reloading
 *      a tile whose terrain is still on its way to READY.
 *   2. WebGPUParticleSystemRenderer & WebGPUParticleComputeDispatcher share
 *      device-scoped bind-group and pipeline layouts across multiple systems
 *      without destroying shared device resources on per-system teardown or
 *      custom sprite upload.
 *   3. WebGPUBillboardRenderer shares device-scoped layouts across collections
 *      and skips massive cold prewarm sets.
 *   4. WebGPUModelPipelineCache skips eager shader module compilation at
 *      construction, compiling lazily via shaderModule_basic.
 *   5. Translucent globe command emission omits main-scene depth-only pre-passes,
 *      tags back-face (0) and front-face (1), routes to Pass.TRANSLUCENT in
 *      GlobeSurfaceTileProviderRendering, and executes order 0 -> 1 -> others.
 *
 * Run: node --test packages/engine/Specs/Renderer/WebGPU/WebGPUWave2ParityAndReuseSpec.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  Cartesian3,
  Cartographic,
  Ellipsoid,
  GeographicProjection,
  Matrix4,
  Visibility,
} from "@cesium/core";
import GeographicTilingScheme from "../../../Source/Core/GeographicTilingScheme.js";
import Pass from "../../../Source/Renderer/Pass.js";
import QuadtreePrimitive from "../../../Source/Scene/QuadtreePrimitive.js";
import QuadtreeTileLoadState from "../../../Source/Scene/QuadtreeTileLoadState.js";
import TerrainState from "../../../Source/Scene/TerrainState.js";
import { bundle } from "../../../../../Tools/visual-regression/lib/engine-stub-bundler.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ENGINE_SOURCE = resolve(HERE, "../../../Source");
const CORE_DIR = resolve(ENGINE_SOURCE, "Core");
const WEBGPU_DIR = resolve(ENGINE_SOURCE, "Renderer/WebGPU");
const SCENE_DIR = resolve(ENGINE_SOURCE, "Scene");

const lf = (text) => text.split("\r\n").join("\n");

globalThis.GPUBufferUsage ??= {
  VERTEX: 0x0020,
  INDEX: 0x0010,
  UNIFORM: 0x0040,
  STORAGE: 0x0080,
  INDIRECT: 0x0100,
  COPY_SRC: 0x0004,
  COPY_DST: 0x0008,
};
globalThis.GPUTextureUsage ??= {
  TEXTURE_BINDING: 0x04,
  COPY_DST: 0x02,
  RENDER_ATTACHMENT: 0x10,
};
globalThis.GPUShaderStage ??= {
  VERTEX: 1,
  FRAGMENT: 2,
  COMPUTE: 4,
};

function createFakeDevice() {
  const counts = {
    bindGroupLayouts: 0,
    pipelineLayouts: 0,
    shaderModules: 0,
    computePipelines: 0,
    renderPipelines: 0,
    buffersDestroyed: [],
    texturesDestroyed: [],
  };
  let nextId = 1;
  return {
    counts,
    features: { has: () => false },
    limits: {},
    createBindGroupLayout(desc) {
      counts.bindGroupLayouts++;
      return { id: nextId++, label: desc?.label ?? "BGL" };
    },
    createPipelineLayout(desc) {
      counts.pipelineLayouts++;
      return {
        id: nextId++,
        label: desc?.label ?? "PL",
        bgls: desc?.bindGroupLayouts,
      };
    },
    createBindGroup(desc) {
      return {
        id: nextId++,
        label: desc?.label ?? "BG",
        entries: desc?.entries,
      };
    },
    createShaderModule(desc) {
      counts.shaderModules++;
      return { id: nextId++, label: desc?.label ?? "SM", code: desc?.code };
    },
    createComputePipeline(desc) {
      counts.computePipelines++;
      return { id: nextId++, label: desc?.label ?? "CP" };
    },
    createRenderPipeline(desc) {
      counts.renderPipelines++;
      return { id: nextId++, label: desc?.label ?? "RP" };
    },
    createTexture(desc) {
      return {
        id: nextId++,
        label: desc?.label ?? "Tex",
        width: desc?.size?.width ?? 1,
        height: desc?.size?.height ?? 1,
        destroyed: false,
        createView() {
          return { id: nextId++ };
        },
        destroy() {
          this.destroyed = true;
          counts.texturesDestroyed.push(this.label);
        },
      };
    },
    createSampler(desc) {
      return { id: nextId++, label: desc?.label ?? "Sampler" };
    },
    createBuffer(desc) {
      return {
        id: nextId++,
        label: desc?.label ?? "Buf",
        size: desc?.size ?? 0,
        destroyed: false,
        destroy() {
          this.destroyed = true;
          counts.buffersDestroyed.push(this.label);
        },
      };
    },
    createCommandEncoder(desc) {
      const pass = {
        setPipeline() {},
        setBindGroup() {},
        dispatchWorkgroups() {},
        end() {},
      };
      return {
        label: desc?.label ?? "Enc",
        beginComputePass: () => pass,
        finish: () => ({}),
      };
    },
    queue: {
      writeBuffer() {},
      writeTexture() {},
      copyExternalImageToTexture() {},
      submit() {},
    },
  };
}

test("QuadtreePrimitive skips medium reload for CULLED_BUT_NEEDED tiles whose terrain is READY and that draw from the mesh", () => {
  const tilingScheme = new GeographicTilingScheme({
    ellipsoid: Ellipsoid.WGS84,
    numberOfLevelZeroTilesX: 1,
    numberOfLevelZeroTilesY: 1,
  });
  const tileProvider = {
    tilingScheme,
    ready: true,
    initialize() {},
    beginUpdate() {},
    endUpdate() {},
    computeTileVisibility: () => Visibility.NONE,
    computeTileLoadPriority: () => 0,
    computeDistanceToTile: () => 1000,
    getLevelMaximumGeometricError: () => 10,
    loadTile() {},
    showTileThisFrame() {},
    updateForNewFrame() {},
  };

  const prim = new QuadtreePrimitive({ tileProvider });
  const makeFrameState = (isWebGPU, frameNumber) => ({
    frameNumber,
    passes: { render: true, pick: false },
    mode: 3,
    mapProjection: new GeographicProjection(Ellipsoid.WGS84),
    camera: {
      positionWC: new Cartesian3(6378237, 0, 0),
      positionCartographic: new Cartographic(0, 0, 100),
      transform: Matrix4.IDENTITY,
      frustum: { sseDenominator: 1 },
    },
    fog: { enabled: false },
    pixelRatio: 1,
    context: {
      isWebGPU,
      drawingBufferWidth: 1280,
      drawingBufferHeight: 720,
    },
    cullingVolume: { computeVisibility: () => Visibility.PARTIAL },
  });

  // First frame populates _levelZeroTiles and rootTraversalDetails
  const initFs = makeFrameState(true, 1);
  prim.beginFrame(initFs);
  prim.render(initFs);
  const setTerrainState = (terrainState) => {
    for (const tile of prim._levelZeroTiles) {
      tile.state = QuadtreeTileLoadState.LOADING;
      tile.renderable = true;
      tile.data = {
        terrainState,
        vertexArray: undefined,
        mesh: { vertices: new Float32Array(3), indices: new Uint16Array(3) },
      };
    }
  };

  // READY terrain drawn from the mesh is loaded: nothing is queued again, and
  // the backend does not decide it.
  setTerrainState(TerrainState.READY);
  const webgpuFrameState = makeFrameState(true, 2);
  prim.beginFrame(webgpuFrameState);
  prim.render(webgpuFrameState);
  assert.equal(prim._tileLoadQueueMedium.length, 0);

  const webglFrameState = makeFrameState(false, 3);
  prim.beginFrame(webglFrameState);
  prim.render(webglFrameState);
  assert.equal(prim._tileLoadQueueMedium.length, 0);

  // A mesh alone is not enough: until the terrain is READY the tile keeps
  // its place in the load queue.
  setTerrainState(TerrainState.TRANSFORMED);
  const loadingFrameState = makeFrameState(true, 4);
  prim.beginFrame(loadingFrameState);
  prim.render(loadingFrameState);
  assert.ok(prim._tileLoadQueueMedium.length >= 1);
});

test("WebGPUParticleComputeDispatcher & WebGPUParticleSystemRenderer share device resources across systems", async () => {
  const rendererPath = resolve(WEBGPU_DIR, "WebGPUParticleSystemRenderer.ts");
  const rendererNs = await bundle({
    path: rendererPath,
    source: lf(readFileSync(rendererPath, "utf8")),
    real: ["Pass.js", "WebGPUParticleComputeDispatcher.ts"],
    realDir: CORE_DIR,
    stubSources: {
      "../../Shaders/WebGPU/Compute/ParticleSimulate.js":
        "export default '@compute @workgroup_size(64) fn resetParticleIndirectArgs() {} @compute @workgroup_size(64) fn simulateAndCompactParticles() {}';",
      "./WebGPUBindGroupLayoutHelpers.js": `
        export const Stage = { COMPUTE: 4, VERTEX: 1, FRAGMENT: 2, VERTEX_FRAGMENT: 3 };
        export const makeBindGroupLayout = (device, label, entries) => device.createBindGroupLayout({ label, entries });
        export const uniformBuffer = (binding, visibility) => ({ binding, visibility });
        export const storageBuffer = (binding, visibility) => ({ binding, visibility });
        export const texture = (binding, visibility) => ({ binding, visibility });
        export const sampler = (binding, visibility) => ({ binding, visibility });
      `,
      "./WebGPUDrawCommand.js": `
        export default class WebGPUDrawCommand { constructor(o) { Object.assign(this, o); } }
      `,
      "./WebGPUFrameCommandEncoder.js": `
        export const getAvailableFrameCommandEncoder = () => null;
      `,
      "./WebGPULogDepth.js": `
        export const isWebGPULogDepthActive = () => false;
      `,
      "./WebGPUSceneFBTargetHelpers.js": `
        export const makeSceneFBTargets = (format) => [{ format }];
      `,
      "./WebGPUDepthConfig.js": `
        export const resolveSceneDepthStencil = (_device, ds) => ds;
      `,
      "./webgpuTypeHelpers.js": `
        export const m4Values = (m) => m;
      `,
    },
  });

  const device = createFakeDevice();
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const makeSystem = () => ({
    show: true,
    enableGpuCompute: true,
    loop: true,
    image: undefined,
    modelMatrix: identity,
    emitterModelMatrix: identity,
    _emitter: { radius: 1 },
    _matrixDirty: true,
    _combinedMatrix: [...identity],
    _startColor: { red: 1, green: 1, blue: 1, alpha: 1 },
    _endColor: { red: 1, green: 1, blue: 1, alpha: 0 },
    _startScale: 1,
    _endScale: 1,
    _emissionRate: 10,
    _minimumSpeed: 1,
    _maximumSpeed: 2,
    _minimumParticleLife: 1,
    _maximumParticleLife: 2,
    _minimumImageSize: { x: 4, y: 4 },
    _maximumImageSize: { x: 4, y: 4 },
    _sizeInMeters: false,
    _lifetime: Number.MAX_VALUE,
    _currentTime: 0,
    _carryOver: 0,
    _isComplete: false,
    _complete: { raiseEvent() {} },
  });

  const pipelineCache = {
    getPipelineSync: () => ({ id: 999 }),
  };
  const frameState = {
    commandList: [],
    context: {
      device,
      drawingBufferWidth: 1280,
      drawingBufferHeight: 720,
      scenePipelineFormat: "rgba16float",
      depthFormat: "depth24plus-stencil8",
      _msaaSamples: 1,
      resourceGeneration: 0,
      webgpuPipelineCache: pipelineCache,
      uniformState: {
        cameraPosition: { x: 0, y: 0, z: 0 },
        view: identity,
        projection: identity,
        currentFrustum: { x: 0.1, y: 1000 },
        oneOverLog2FarDepthFromNearPlusOne: 0.01,
      },
    },
  };

  const s1 = makeSystem();
  const s2 = makeSystem();
  rendererNs.updateWebGPUParticleSystem(s1, frameState);
  rendererNs.updateWebGPUParticleSystem(s2, frameState);

  assert.equal(device.counts.bindGroupLayouts, 2); // 1 compute + 1 render BGL shared
  assert.equal(device.counts.pipelineLayouts, 2); // 1 compute + 1 render PL shared
  assert.equal(device.counts.shaderModules, 2); // 1 compute + 1 render module shared
  assert.equal(device.counts.computePipelines, 2); // 1 reset + 1 sim pipeline shared
  assert.equal(
    s1._webgpuParticleCache.pipelineLayout,
    s2._webgpuParticleCache.pipelineLayout,
  );
  assert.equal(
    s1._webgpuParticleCache.quadVertexBuffer,
    s2._webgpuParticleCache.quadVertexBuffer,
  );
  assert.equal(
    s1._webgpuParticleCache.spriteTexture,
    s2._webgpuParticleCache.spriteTexture,
  );

  // Uploading custom sprite image or destroying s1 must NOT destroy shared device resources
  s1.image = { width: 16, height: 16 };
  rendererNs.updateWebGPUParticleSystem(s1, frameState);
  assert.equal(
    device.counts.texturesDestroyed.includes("ParticleSystem_DefaultDisc"),
    false,
  );
  assert.notEqual(
    s1._webgpuParticleCache.spriteTexture,
    s2._webgpuParticleCache.spriteTexture,
  );

  rendererNs.destroyWebGPUParticleSystemResources(s1);
  assert.equal(s2._webgpuParticleCache.quadVertexBuffer.destroyed, false);
  assert.equal(s2._webgpuParticleCache.quadIndexBuffer.destroyed, false);
  assert.equal(s2._webgpuParticleCache.spriteTexture.destroyed, false);
  assert.equal(
    device.counts.texturesDestroyed.includes("ParticleSystem_SpriteImage"),
    true,
  );
});

test("WebGPUBillboardRenderer shares device layouts and avoids massive eager prewarm", async () => {
  const rendererPath = resolve(WEBGPU_DIR, "WebGPUBillboardRenderer.js");
  const ns = await bundle({
    path: rendererPath,
    source: lf(readFileSync(rendererPath, "utf8")),
    real: [
      "Pass.js",
      "SceneMode.js",
      "HeightReference.js",
      "VerticalOrigin.js",
      "BlendOption.js",
      "WebGPUShaderDefines.ts",
    ],
    realDir: CORE_DIR,
    stubSources: {
      "./WebGPUBuffer.js": `
        export default { createUniformBuffer: () => ({ buffer: {}, destroy() {} }) };
      `,
      "./WebGPUDrawCommand.js": `
        export default class WebGPUDrawCommand { constructor(o) { Object.assign(this, o); } }
      `,
      "./WebGPUCollectionCameraUB.js": `
        export default class WebGPUCollectionCameraUB {
          bindUniformState() {}
          makeResolver() { return () => undefined; }
        }
      `,
      "./WebGPUCollectionShaders.js": `
        export const getCollectionShaderSource = () => "wgsl";
      `,
      "./WebGPUShaderPreprocessor.js": `
        export const preprocess = (s) => s;
      `,
      "./WebGPUSceneFBTargetHelpers.js": `
        export const makeSceneFBTargets = (format) => [{ format }];
      `,
      "./WebGPUBindGroupLayoutHelpers.js": `
        export const Stage = { VERTEX: 1, FRAGMENT: 2, VERTEX_FRAGMENT: 3 };
        export const makeBindGroupLayout = (device, label, entries) => device.createBindGroupLayout({ label, entries });
        export const uniformBuffer = (b, v) => ({ b, v });
        export const texture = (b, v) => ({ b, v });
        export const sampler = (b, v) => ({ b, v });
      `,
      "./WebGPULogDepth.js": `
        export const isWebGPULogDepthActive = () => false;
        export const isWebGPUPickLogDepthActive = () => false;
      `,
      "./WebGPUDepthConfig.js": `
        export const getSceneNearDepth = () => 0;
        export const resolveSceneDepthStencil = (_d, ds) => ds;
      `,
      "./WebGPUCollectionPackHelpers.js": `
        export const encodeDisableDepthTestDistance = () => 0;
        export const packNearFarScalar = () => {};
      `,
      "./WebGPUCollectionRendererBase.js": `
        export const beginCollectionFrame = () => {};
        export const endCollectionFrame = () => {};
        export const invalidatePipelinesOnSceneFormatChange = () => {};
        export const computeNoDepthTest = () => false;
        export const pipelineKeyWithDepthFlag = (d, f) => d * 2 + (f ? 1 : 0);
        export const getOrCreateInstanceManager = () => ({ destroy() {} });
        export const syncInstancesAndConsume = (m, opts, consume) => {
          consume();
          return { buffer: { size: 1 }, prevBuffer: undefined, visibleCount: opts.length };
        };
        export const validateInstanceSyncResult = () => true;
        export const ensurePickInstanceBuffer = () => ({});
        export const writePickInstances = () => 1;
        export const makeDeviceShaderModuleCacheAccessor = () => {
          const map = new WeakMap();
          return (dev) => {
            let entry = map.get(dev);
            if (!entry) {
              entry = {
                prewarm(id, src, sets) {
                  (dev.__prewarmed ??= []).push({ id, sets });
                },
                getOrCreate(id, src, defines) {
                  return { id, defines };
                },
              };
              map.set(dev, entry);
            }
            return entry;
          };
        };
      `,
      "./WebGPUDerivedCommand.js": `
        export const DerivedCommandType = { PICK: 0 };
        export const WebGPUDerivedCommand = {
          resolveVariantPipeline(_d, _c, entry) {
            entry.pipeline = { id: 1 };
            return entry.pipeline;
          },
          deriveDescriptor: (d) => d,
        };
      `,
    },
  });

  const device = createFakeDevice();
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const context = {
    device,
    canvas: { clientWidth: 1280, clientHeight: 720 },
    drawingBufferWidth: 1280,
    drawingBufferHeight: 720,
    scenePipelineFormat: "bgra8unorm",
    depthFormat: "depth24plus-stencil8",
    _msaaSamples: 1,
    webgpuPipelineCache: {
      getPipeline: () => Promise.resolve({ id: 1 }),
      getPipelineSync: () => null,
    },
    uniformState: {
      view: identity,
      projection: identity,
      viewport: { width: 1280, height: 720 },
    },
  };
  const makeCol = () => ({
    length: 1,
    _billboards: [{ show: true, position: { x: 6378137, y: 0, z: 0 } }],
    _billboardsToUpdate: [],
    _billboardsToUpdateIndex: 0,
    _blendOption: 0,
    _boundingVolume: undefined,
    _commandOrdering: { sortLayer: 50, sortPriority: 0, materialSortId: 0 },
    _consumeDirtyState() {},
  });
  const fs = {
    context,
    passes: { render: true, pick: false },
    camera: { positionWC: new Cartesian3(6378237, 0, 0) },
    mode: 3,
    morphTime: 1,
  };
  ns.updateWebGPUBillboards(makeCol(), fs, []);
  ns.updateWebGPUBillboards(makeCol(), fs, []);

  assert.equal(device.counts.bindGroupLayouts, 1);
  assert.equal(device.counts.pipelineLayouts, 1);
  assert.equal(device.__prewarmed.length, 1);
  assert.deepEqual(device.__prewarmed[0].sets, [0, 32768]);
});

test("WebGPUModelPipelineCache skips eager shader module compiles on init", async () => {
  const cachePath = resolve(WEBGPU_DIR, "WebGPUModelPipelineCache.ts");
  const mod = await bundle({
    path: cachePath,
    source: lf(readFileSync(cachePath, "utf8")),
    real: ["WebGPUShaderDefines.ts"],
    realDir: CORE_DIR,
    stubSources: {
      "./WebGPUDeviceRuntimeCapabilities.js":
        "export const getDeviceRuntimeCapabilities = () => ({ snorm1010102: false });",
      "./WebGPUModelTopology.js": `
        export const MODEL_TOPOLOGY_TRIANGLE_LIST = { key: "tl", topology: "triangle-list" };
        export const modelTopologyRealizationFrom = () => MODEL_TOPOLOGY_TRIANGLE_LIST;
      `,
      "./WebGPUDrawCommand.js": "export {};",
      "./WebGPUEffectsBindGroup.js":
        "export const getEffectsBindGroupLayout = (d) => d.createBindGroupLayout({ label: 'EffectsBGL' });",
      "./WebGPUSnapPayload.js":
        "export const SNAP_PAYLOAD_FORMAT = 'rgba8unorm';",
      "./WebGPUDepthConfig.js":
        "export const getSceneDepthFormat = () => 'depth24plus-stencil8';",
      "./WebGPUModelMetadataVariantKey.js":
        "export const buildModelMetadataVariantKey = () => '';",
      "./WebGPUModelDeviceResources.js": `
        export const acquireWebGPUModelDeviceResources = (d) => ({
          cameraBGL: d.createBindGroupLayout({ label: 'CamBGL' }),
          instanceBGL: d.createBindGroupLayout({ label: 'InstBGL' }),
          materialBGLCache: new Map(),
          defaultWhiteTexture: d.createTexture({ label: 'w', size: { width: 1, height: 1 } }),
          defaultWhiteTextureView: {},
          defaultNormalTexture: d.createTexture({ label: 'n', size: { width: 1, height: 1 } }),
          defaultNormalTextureView: {},
          defaultBlackTexture: d.createTexture({ label: 'b', size: { width: 1, height: 1 } }),
          defaultBlackTextureView: {},
          defaultSampler: {},
          defaultIBLCubemap: {},
          defaultIBLCubemapView: {},
          defaultIBLSampler: {},
          defaultSHBuffer: {},
          defaultBrdfLut: {},
          defaultBrdfLutView: {},
          defaultBrdfLutSampler: {},
          defaultPropertyTexture: {},
          defaultPropertyTextureView: {},
          propertyTextureSampler: {},
          defaultNormalBuffer: {},
          defaultTangentBuffer: {},
        });
        export const getOrCreateWebGPUModelPipelineLayoutCache = () => new Map();
        export const releaseWebGPUModelDeviceResources = () => {};
      `,
      "./WebGPUModelMaterialBGLAndSamplers.js": `
        export const BGL_FLAG_IMAGERY_DRAPING = 1 << 20;
        export const MATERIAL_DEFINE_MASK = 0xffff;
        export const buildMaterialBGL = (d) => d.createBindGroupLayout({ label: 'MatBGL' });
        export const buildModelPropertyTableEntries = () => [];
        export const buildModelPropertyTextureEntries = () => [];
        export const computeKey = () => 'k';
        export const resolveModelSamplerForReader = () => ({});
        export const topologyVariantKey = () => 'tl';
      `,
      "./WebGPUModelVertexAndColorBuilders.js": `
        export const ALPHA_BLEND = 2;
        export const ALPHA_MASK = 1;
        export const ALPHA_OPAQUE = 0;
        export const buildColorPipelineDescriptor = () => ({});
      `,
      "./WebGPUModelDerivedPipelineBuilders.js": `
        export const clampToPickFormat = (f) => f;
        export const createSnapPipeline = () => ({});
      `,
      "./WebGPUModelShaderComposition.js": `
        export const assignModelPoolDefaultAliases = () => {};
        export const buildModelOITColorConfig = () => null;
        export const composeModelColorShaderSource = () => ({ moduleKey: 'm0', fullSource: '' });
        export const getOrCreateModelErrorPipeline = () => ({});
        export const getOrCreateModelShaderModule = (host, md) => host._device.createShaderModule({ label: 'Model_' + md });
      `,
      "./WebGPUModelVariantBuilders.js": `
        export const getCaptureVariantPipeline = () => ({});
        export const getClassificationVariantPipeline = () => ({});
        export const getDepthWriteModelPipeline = () => ({});
        export const getErrorVariantPipeline = () => ({});
        export const getFeaturePickVariantPipeline = () => ({});
        export const getMaterialColorVariantPipeline = () => ({});
        export const getPickVariantPipeline = () => ({});
        export const getPickVariantPipelineAsync = async () => ({});
        export const getSilhouetteVariantPipeline = () => ({});
        export const getSnapVariantPipeline = () => ({});
        export const getVelocityVariantPipeline = () => ({});
      `,
      "./WebGPUModelVariantStateAndGetters.js": `
        export const getCaptureVariantPipeline = () => ({});
        export const getClassificationVariantPipeline = () => ({});
        export const getDepthWriteModelPipeline = () => ({});
        export const getOrCreateSharedModelDerivedPipeline = () => ({});
        export const getPickHoverVariantPipeline = () => ({});
        export const getPickMetadataVariantPipeline = () => ({});
        export const getPickPrecisePass1VariantPipeline = () => ({});
        export const getPickPrecisePass2VariantPipeline = () => ({});
        export const getPickVariantPipeline = () => ({});
        export const getSilhouetteColorVariantPipeline = () => ({});
        export const getSilhouetteModelVariantPipeline = () => ({});
        export const getVelocityVariantPipeline = () => ({});
        export const updateModelColorFlag = () => false;
        export const updateModelDiscardGuards = () => false;
        export const updateModelLogDepth = () => false;
        export const updateModelPickLogDepth = () => false;
        export const updateModelSceneFormat = () => false;
        export const updateModelSilhouette = () => false;
        export const updateModelSplit = () => false;
        export const updateModelWaterSceneVolume = () => false;
      `,
    },
  });

  const device = createFakeDevice();
  const cache = new mod.default(device, null, "bgra8unorm", 1, 0);
  assert.equal(device.counts.shaderModules, 0);
  const m = cache.shaderModule_basic;
  assert.ok(m);
  assert.equal(device.counts.shaderModules, 1);
  assert.equal(cache.shaderModule_basic, m);
  assert.equal(device.counts.shaderModules, 1);
});

test("Translucent globe omits depth-only pre-pass and executes back(0) -> front(1) -> other in Pass.TRANSLUCENT", async () => {
  const wgPath = resolve(
    WEBGPU_DIR,
    "WebGPUGlobeWaterAndMaterialBindGroups.ts",
  );
  const wgNs = await bundle({
    path: wgPath,
    source: lf(readFileSync(wgPath, "utf8")),
    real: [],
    realDir: CORE_DIR,
    stubSources: {
      "./WebGPUGlobeMaterial.js": `
        export const aggregateCompositeUniforms = () => ({});
        export const assembleMaterialWGSLSource = () => "";
        export const buildMaterialPrelude = () => "";
        export const packMaterialUBO = () => {};
        export const resolveMaterialTextureView = () => ({});
        export const rewriteMaterialBody = (s) => s;
      `,
      "./WebGPUGlobeSurfacePipelineKey.js":
        "export const buildGlobePipelineCacheKey = () => 'k';",
      "./WebGPUGlobeSurfacePipelines.js":
        "export const descriptorToGPU = (d) => d;",
      "./WebGPUGlobeSurfaceTextures.js": `
        export const getOrCreateImageryTexture = () => null;
        export const uploadImageSource = () => {};
      `,
      "./WebGPUGlobeSurfaceTypes.js":
        "export const TOROIDAL_CLIPMAP_UNIFORM_BYTES = 64;",
      "./WebGPUGlobeTilePassBatcher.js": `
        export const appendGlobePrimaryPassCommand = (_h, cmds, pipeline) => cmds.push({ kind: 'front', pipeline });
        export const appendGlobeTranslucentBackCommand = (_h, cmds) => cmds.push({ kind: 'back' });
        export const appendGlobeOpaqueBackCommand = (_h, cmds) => cmds.push({ kind: 'opaqueBack' });
        export const buildGlobeTileDrawDescriptor = (pipeline) => ({ kind: 'depthOnly', pipeline });
        export const packGlobeTilePassUniformsAndIndexState = () => ({});
      `,
      "./WebGPUGlobeToroidalClipmap.js": `
        export const createToroidalGroup2BindGroup = () => ({});
        export const packToroidalClipmapUniformFloats = () => {};
      `,
      "./WebGPUGlobeSurfaceWaterMasks.js":
        "export const getOrCreateWaterMaskTexture = () => null;",
      "./WebGPUVectorTileResources.js": `
        export const resolveVectorTileBuffer = () => ({});
        export const VECTOR_TILE_PLACEHOLDER_BYTES = 16;
      `,
      "./webgpuTypeHelpers.js": "export const gpuData = (x) => x;",
    },
  });

  const emitted = [];
  const fakeHost = {
    _enhancedOceanEnabled: false,
    _createWaterOceanMaterialBindGroup: () => ({}),
  };
  wgNs.emitGlobePrimaryAndTranslucentPassCommands(
    fakeHost,
    emitted,
    { label: "frontPipe" },
    { label: "prodPipe" },
    null,
    {
      bindGroup0: {},
      bindGroup1: {},
      baseBindGroups: [{}, {}, {}, {}],
      bindGroup0DynamicOffsets: [0, 0, 0],
      drawState: {},
    },
    {},
    { level: 0, x: 0, y: 0, rectangle: {} },
    {},
    {},
    {},
    null,
    undefined,
    {
      debugWireframe: false,
      cameraUnderground: false,
      globeTranslucent: true,
      backTranslucent: true,
    },
    false,
    false,
  );
  assert.deepEqual(
    emitted.map((c) => [c.kind, c.globeTranslucentOrder]),
    [
      ["back", 0],
      ["front", 1],
    ],
  );

  // Verify executeTranslucentPass preserves back(0) -> front(1) -> distance-sorted others
  const tpPath = resolve(WEBGPU_DIR, "WebGPUSceneRendererTranslucentPass.ts");
  const executed = [];
  const tpNs = await bundle({
    path: tpPath,
    source: lf(readFileSync(tpPath, "utf8")),
    real: ["Pass.js"],
    realDir: CORE_DIR,
    stubSources: {
      "./WebGPUBuffer.js": "export default class WebGPUBuffer {}",
      "./WebGPUOIT.js": "export class WebGPUOIT {}",
      "./WebGPUSceneRenderer.js": `
        export function executeBatch(commands, count) {
          for (let i = 0; i < count; i++) {
            commands[i].recorded(commands[i].id);
          }
        }
        export function sortCommandsBackToFront(commands, count) {
          const subset = commands.slice(0, count).sort((a, b) => (b.dist ?? 0) - (a.dist ?? 0));
          for (let i = 0; i < count; i++) commands[i] = subset[i];
        }
        export function sortGaussianSplatsBackToFront() {}
      `,
    },
  });

  const rec = (id) => executed.push(id);
  const commands = [
    { id: "front-tile", _globeTranslucentOrder: 1, dist: 100, recorded: rec },
    { id: "billboard-near", dist: 10, recorded: rec },
    { id: "back-tile", _globeTranslucentOrder: 0, dist: 50, recorded: rec },
    { id: "billboard-far", dist: 500, recorded: rec },
  ];
  const frustumCommands = { commands: [], indices: [] };
  frustumCommands.commands[Pass.TRANSLUCENT] = commands;
  frustumCommands.indices[Pass.TRANSLUCENT] = commands.length;
  tpNs.executeTranslucentPass(
    {
      _oit: null,
      _webgpuOITEnabled: false,
      _webgpuOITActiveThisFrame: false,
      _deferredOITSplats: null,
      _maybeGPUCullTranslucent: (c, n) => ({ commands: c, count: n }),
    },
    frustumCommands,
    {
      scene: {},
      context: { uniformState: { updatePass() {} } },
      passState: {},
      useOIT: false,
      picking: false,
    },
  );
  assert.deepEqual(executed, [
    "back-tile",
    "front-tile",
    "billboard-far",
    "billboard-near",
  ]);
  assert.equal(
    readFileSync(
      resolve(SCENE_DIR, "GlobeSurfaceTileProviderRendering.js"),
      "utf8",
    ).includes("command._globeTranslucentOrder = routeToTranslucentPass"),
    true,
  );
});
