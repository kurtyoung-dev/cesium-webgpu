/**
 * Pure-Node verification of Phase 4 Wave 3 WebGPU parity fixes:
 *   1. WebGPUGlobeSurfaceTileUB: latitude-only cartographicLimitRectangle sets
 *      flags.y = 1.0 while Rectangle.MAX_VALUE keeps flags.y = 0.0.
 *   2. GlobeTerrain.wgsl: SCENE2D / COLUMBUS_VIEW evaluate day/night terminator
 *      with world-space ECEF normal + world light direction rather than 2D
 *      rotated modifiedModelView.
 *   3. WebGPUPrimitiveCommands: polyline appearance builders skip or filter
 *      hidden batch-table instances (show === 0).
 *   4. WebGPUSceneRenderer3DTilePasses + WebGPUGroundPrimitiveRenderer +
 *      WebGPUGroundPolylineRenderer:
 *        a) skip Pass.CESIUM_3D_TILE_CLASSIFICATION when no 3D tiles exist,
 *        b) share device layouts across GroundPrimitive instances,
 *        c) encode per-instance vertex colors (and -1 sentinel for materials),
 *        d) resolve loaded material._imageSources.image & upload synchronously,
 *        e) PolylineGlow shades with u.materialColor & core emission.
 *   5. WebGPUPostProcessConfigSync + WebGPUDepthOfFieldEffect + DepthOfField.wgsl:
 *      maps stage delta/stepSize into blurDelta/stepSize with focalRange=0
 *      selecting Cesium's DepthOfField.glsl computeDepthBlur curve.
 *
 * Run: node --test packages/engine/Specs/Renderer/WebGPU/WebGPUWave3ParitySpec.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  Cartesian3,
  ComponentDatatype,
  Matrix4,
  Rectangle,
} from "@cesium/core";
import Pass from "../../../Source/Renderer/Pass.js";
import { bundle } from "../../../../../Tools/visual-regression/lib/engine-stub-bundler.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../../../..");
const ENGINE_SOURCE = resolve(HERE, "../../../Source");
const WEBGPU_DIR = resolve(ENGINE_SOURCE, "Renderer/WebGPU");
const CORE_PKG_DIR = resolve(REPO_ROOT, "packages/core");

const lf = (text) => text.split("\r\n").join("\n");

globalThis.GPUBufferUsage ??= {
  VERTEX: 0x0020,
  INDEX: 0x0010,
  UNIFORM: 0x0040,
  STORAGE: 0x0080,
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
    renderPipelines: 0,
    writeTextures: 0,
    copiedImages: [],
    createdBuffers: [],
  };
  let nextId = 1;
  return {
    counts,
    features: { has: () => false },
    limits: {},
    createBindGroupLayout(desc) {
      counts.bindGroupLayouts++;
      return {
        id: nextId++,
        label: desc?.label ?? "BGL",
        entries: desc?.entries,
      };
    },
    createPipelineLayout(desc) {
      counts.pipelineLayouts++;
      return {
        id: nextId++,
        label: desc?.label ?? "PL",
        bindGroupLayouts: desc?.bindGroupLayouts,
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
    createRenderPipeline(desc) {
      counts.renderPipelines++;
      return { id: nextId++, label: desc?.label ?? "RP", desc };
    },
    createTexture(desc) {
      return {
        id: nextId++,
        label: desc?.label ?? "Tex",
        size: desc?.size,
        createView() {
          return { id: nextId++ };
        },
        destroy() {},
      };
    },
    createSampler(desc) {
      return { id: nextId++, label: desc?.label ?? "Sampler" };
    },
    createBuffer(desc) {
      const buf = {
        id: nextId++,
        label: desc?.label ?? "Buf",
        size: desc?.size ?? 0,
        destroyed: false,
        destroy() {
          this.destroyed = true;
        },
      };
      counts.createdBuffers.push(buf);
      return buf;
    },
    queue: {
      writeBuffer() {},
      writeTexture() {
        counts.writeTextures++;
      },
      copyExternalImageToTexture(src, dst, extent) {
        counts.copiedImages.push({ src, dst, extent });
      },
    },
  };
}

test("1. WebGPUGlobeSurfaceTileUB enables flags.y for latitude-only cartographicLimitRectangle", async () => {
  const mod = await bundle({
    path: resolve(WEBGPU_DIR, "__wave3-tile-ub-entry.ts"),
    source: [
      'export { createTileUniformBuffer } from "./WebGPUGlobeSurfaceTileUB.js";',
      'export { FLAGS_OFFSET, TILE_UNIFORM_BYTES } from "./WebGPUGlobeSurfaceTypes.js";',
    ].join("\n"),
    real: [
      "WebGPUGlobeSurfaceTileUB",
      "WebGPUGlobeSurfaceTypes",
      "WebGPUGlobeTunables",
    ],
    realDir: CORE_PKG_DIR,
    stubSources: {
      "../../Scene/GlobeOceanWaveClock.js":
        "export const OCEAN_WAVE_NOMINAL_FPS = 60;",
      "../../Scene/SceneMode.js":
        "export default { SCENE2D: 2, SCENE3D: 3, COLUMBUS_VIEW: 1, MORPHING: 0 };",
      "./WebGPUGlobeSurfaceCameraUB.js":
        "export function writeUniformSlice(_d,_u,o,v){ return o+v; }",
      "./WebGPUGlobeSurfaceTileBlocksUB.js": `
        export function logDebugTileFog() {}
        export function logDebugTileFogMissing() {}
        export function logDebugTileLayerCount() {}
        export function packImageryLayerParameters() {}
        export function packTileFogVisualDensityAndSplit(_d,o){ return o; }
        export function packTileHsbShiftRgb(_d,o){ return o; }
        export function packTileInitialColorAndTranslucencyRect() {}
        export function packTileWaterMaskClipNightFadeExaggeration() {}
      `,
      "../../Scene/GlobeSurfaceWeathering.js":
        "export function resolveGlobeTerrainPbrSynthesis() { return { active: false, cliffStrength: 0 }; } export const TERRAIN_ENU_LON_CYCLES = 1; export const TERRAIN_ENU_LAT_CYCLES = 1;",
      "../../Scene/GlobeNightImagery.js": `
        export const nightImageryTileIsRetired = () => false;
        export const resolveNightImageryFadeTilePixels = () => 1;
      `,
      "./WebGPUGlobeLightingFade.js": `
        export const DEFAULT_LIGHTING_FADE_IN_DISTANCE = 2e7;
        export const DEFAULT_LIGHTING_FADE_OUT_DISTANCE = 1e7;
        export const computeLightingFade = () => 0;
      `,
      "./WebGPUVectorTileResources.js":
        "export const vectorTileMetersPerUv = () => 1;",
      "./WebGPUGlobeFragmentDebug.js":
        "export const getActiveDebugSentinel = () => 0;",
      "./WebGPUAlignmentAndMathUtils.js":
        "export const fractionalPart = (v) => v - Math.floor(v);",
      "./WebGPUGlobeSurfaceTextures.js":
        "export const resolveImageryProjection = () => false;",
      "../../Core/TideModel.js": "export default { compute: () => 0 };",
      "../../Scene/OceanTideAtlasHelper.js":
        "export const evaluateUnifiedTideMeters = () => 0;",
    },
  });

  const data = new Float32Array(mod.TILE_UNIFORM_BYTES / 4);
  const host = {
    _tileUniformData: data,
    _tileUniformU32View: new Uint32Array(data.buffer),
    _tileUniformSlotPool: {
      writeTileSlot: () => ({ buffer: {}, offset: 0, size: 0 }),
    },
    _diagLastLayerCountLogMs: 0,
    _diagLastFogLogMs: 0,
    _diagFogMissingLogged: false,
  };
  const frameState = {
    mode: 3,
    camera: { positionWC: new Cartesian3(1e7, 0, 0) },
    fog: { enabled: false },
  };
  const tile = { level: 0, x: 0, y: 0, rectangle: Rectangle.MAX_VALUE };

  // Full-longitude [-180..180] but latitude-restricted [-23.43687..23.43687]
  const coffeeBelt = Rectangle.fromDegrees(-180, -23.43687, 180, 23.43687);
  mod.createTileUniformBuffer(
    host,
    createFakeDevice(),
    {},
    { cartographicLimitRectangle: coffeeBelt },
    frameState,
    tile,
    [],
    false,
  );
  assert.equal(
    data[mod.FLAGS_OFFSET + 1],
    1.0,
    "latitude-only limit must set flags.y = 1.0",
  );

  mod.createTileUniformBuffer(
    host,
    createFakeDevice(),
    {},
    { cartographicLimitRectangle: Rectangle.MAX_VALUE },
    frameState,
    tile,
    [],
    false,
  );
  assert.equal(
    data[mod.FLAGS_OFFSET + 1],
    0.0,
    "Rectangle.MAX_VALUE must keep flags.y = 0.0",
  );
});

test("2. GlobeTerrain.wgsl uses world-space ECEF normal and world sun dir in 2D/CV", () => {
  const wgsl = lf(
    readFileSync(
      resolve(ENGINE_SOURCE, "Shaders/WebGPU/Globe/GlobeTerrain.wgsl"),
      "utf8",
    ),
  );
  assert.ok(
    wgsl.includes(
      "let dayNightNormal = select(\n    dayNightNormalEC,\n    normalize(input.v_positionMC),\n    camera.sceneMode < 2.5,",
    ),
    "must select normalize(input.v_positionMC) when sceneMode < 2.5",
  );
  assert.ok(
    wgsl.includes(
      "let dayNightSunDir = select(\n    sunDir,\n    normalize(camera.atmosphereLightDirectionAndIntensity.xyz),\n    camera.sceneMode < 2.5,",
    ),
    "must select world atmosphereLightDirectionAndIntensity.xyz when sceneMode < 2.5",
  );
  assert.ok(
    wgsl.includes("computeDayNightFade(dayNightNormal, dayNightSunDir)"),
  );
  assert.ok(
    wgsl.includes("computeDayNightDiffuse(dayNightNormal, dayNightSunDir)"),
  );
  assert.ok(
    wgsl.includes("computeTerminatorGlow(dayNightNormal, dayNightSunDir)"),
  );
});

test("3. WebGPUPrimitiveCommands polyline builders filter hidden batch-table instances (show === 0)", async () => {
  const pcPath = resolve(WEBGPU_DIR, "WebGPUPrimitiveCommands.ts");
  const mod = await bundle({
    path: pcPath,
    source: lf(readFileSync(pcPath, "utf8")),
    real: ["WebGPUBuffer", "WebGPUDrawCommand"],
    realDir: CORE_PKG_DIR,
    stubSources: {
      "./WebGPUShaderModule.js": "export default { create: () => ({}) };",
      "./WebGPUDepthConfig.js":
        "export const resolveSceneDepthStencil = () => ({});",
      "./WebGPUBindGroupLayoutHelpers.js": `
        export const Stage = { VERTEX: 1, FRAGMENT: 2, VERTEX_FRAGMENT: 3 };
        export const makeBindGroupLayout = (_d, _l, entries) => ({ entries });
        export const sampler = () => ({});
        export const texture = () => ({});
        export const uniformBuffer = () => ({});
      `,
      "./WebGPUTexture.js": "export const WebGPUTexture = {};",
      "./RenderStateToPipelineVariant.js": `
        export const renderStateToBlendState = () => undefined;
        export const applyPerEncoderState = () => {};
      `,
      "./WebGPUPrimitiveShaders.js": `
        export const selectWebGPUShader = () => ({ type: "flat", code: "" });
        export const getVertexLayoutForShader = () => ({ floatsPerVertex: 6, stride: 24, layout: {} });
        export const getPickShaderForType = () => "";
        export const getMaterialPickShaderForType = () => "";
        export const isPhongShader = () => false;
        export const isTexturedShader = () => false;
        export const selectMaterialShader = () => ({ type: "flat", code: "" });
        export const getMaterialVertexLayout = () => ({ floatsPerVertex: 8, stride: 32, layout: {} });
        export const isMaterialLitShader = () => false;
        export const isPBRShader = () => false;
        export const getShaderSource = () => "";
        export const getPolylineAppearanceVertexLayout = () => ({
          floatsPerVertex: 42,
          stride: 168,
          layout: {},
        });
        export const selectPolylineMaterialShader = () => ({
          type: "PolylineColor",
          code: "",
          needsTexture: false,
        });
        export const getPolylineMaterialVertexLayout = () => ({
          floatsPerVertex: 40,
          stride: 160,
          layout: {},
        });
      `,
      "./WebGPUShaderPreprocessor.js": "export const preprocess = (s) => s;",
      "./WebGPUShaderDefines.js":
        "export const ShaderDefine = { LOG_DEPTH: 1 };",
      "./WebGPULogDepth.js": `
        export const isWebGPULogDepthActive = () => false;
        export const isWebGPUPickLogDepthActive = () => false;
      `,
      "./WebGPUMaterialUploadState.js": `
        export const createMaterialUploadState = () => ({});
        export const uploadMaterialUniformBuffer = () => {};
      `,
      "./WebGPUEffectsBindGroup.js": `
        export const getEffectsBindGroupLayout = () => ({});
        export const getPlaceholderEffects = () => ({ bindGroup: {} });
        export const createEffectsBindGroup = () => ({});
      `,
      "./WebGPUPipelineCache.js": "export default {};",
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

  const device = createFakeDevice();
  const makeFrameState = () => ({
    mode: 3,
    camera: {
      positionWC: new Cartesian3(6378137, 0, 0),
      transform: Matrix4.IDENTITY,
    },
    passes: { render: true, pick: false },
    context: {
      device,
      scenePipelineFormat: "bgra8unorm",
      depthFormat: "depth24plus-stencil8",
      _msaaSamples: 1,
      uniformState: {
        view: Matrix4.IDENTITY,
        projection: Matrix4.IDENTITY,
        modelViewProjectionRelativeToEye: Matrix4.IDENTITY,
        previousViewProjection: Matrix4.IDENTITY,
        viewport: { width: 1280, height: 720 },
      },
    },
  });

  const makeLineGeometry = (batchIdVals, indices) => {
    const numVerts = batchIdVals.length;
    const f3 = (n) => new Float32Array(n * 3).fill(1);
    const f2 = (n) => new Float32Array(n * 2).fill(1);
    return {
      attributes: {
        position3DHigh: { values: f3(numVerts), componentsPerAttribute: 3 },
        position3DLow: { values: f3(numVerts), componentsPerAttribute: 3 },
        prevPosition3DHigh: { values: f3(numVerts), componentsPerAttribute: 3 },
        prevPosition3DLow: { values: f3(numVerts), componentsPerAttribute: 3 },
        nextPosition3DHigh: { values: f3(numVerts), componentsPerAttribute: 3 },
        nextPosition3DLow: { values: f3(numVerts), componentsPerAttribute: 3 },
        expandAndWidth: { values: f2(numVerts), componentsPerAttribute: 2 },
        st: { values: f2(numVerts), componentsPerAttribute: 2 },
        batchId: {
          values: new Float32Array(batchIdVals),
          componentsPerAttribute: 1,
        },
      },
      indices,
    };
  };

  // Batch with instance 0 visible (show=1) and instance 1 hidden (show=0)
  const batchTable = {
    getBatchedAttribute(idx, attrIdx) {
      assert.equal(attrIdx, 0);
      return idx === 0 ? 1 : 0;
    },
  };
  const geom = makeLineGeometry(
    [0, 0, 0, 1, 1, 1],
    new Uint16Array([0, 1, 2, 3, 4, 5]),
  );
  const primitive = {
    show: true,
    modelMatrix: Matrix4.IDENTITY,
    _allowPicking: false,
    _numberOfInstances: 2,
    _batchTable: batchTable,
    _batchTableAttributeIndices: { show: 0 },
    _webgpuGeometryData: [geom],
  };

  const colorCommands = [];
  mod.createWebGPUCommands(
    primitive,
    { constructor: { name: "PolylineColorAppearance" }, renderState: {} },
    null,
    false,
    false,
    colorCommands,
    [],
    makeFrameState(),
  );
  assert.equal(colorCommands.length, 1);
  assert.equal(
    colorCommands[0].indexCount,
    3,
    "hidden triangle must be stripped from PolylineColorAppearance",
  );

  const hiddenOnlyGeom = makeLineGeometry(
    [1, 1, 1],
    new Uint16Array([0, 1, 2]),
  );
  const hiddenPrimitive = {
    ...primitive,
    _webgpuGeometryData: [hiddenOnlyGeom],
    _webgpuPolylineCache: undefined,
  };
  const hiddenColorCmds = [];
  mod.createWebGPUCommands(
    hiddenPrimitive,
    { constructor: { name: "PolylineColorAppearance" }, renderState: {} },
    null,
    false,
    false,
    hiddenColorCmds,
    [],
    makeFrameState(),
  );
  assert.equal(
    hiddenColorCmds.length,
    0,
    "all-hidden PolylineColorAppearance geometry must be omitted",
  );

  const matPrimitive = {
    show: true,
    modelMatrix: Matrix4.IDENTITY,
    _allowPicking: false,
    _numberOfInstances: 2,
    _batchTable: batchTable,
    _batchTableAttributeIndices: { show: 0 },
    _webgpuGeometryData: [geom],
  };
  const matCommands = [];
  mod.createWebGPUCommands(
    matPrimitive,
    { constructor: { name: "PolylineMaterialAppearance" }, renderState: {} },
    { uniforms: {} },
    false,
    false,
    matCommands,
    [],
    makeFrameState(),
  );
  assert.equal(matCommands.length, 1);
  assert.equal(
    matCommands[0].indexCount,
    3,
    "hidden triangle must be stripped from PolylineMaterialAppearance",
  );
});

test("4a. WebGPUSceneRenderer3DTilePasses skips 3D-tile classification when no 3D tiles exist", async () => {
  const tpPath = resolve(WEBGPU_DIR, "WebGPUSceneRenderer3DTilePasses.ts");
  const executedPasses = [];
  const mod = await bundle({
    path: tpPath,
    source: lf(readFileSync(tpPath, "utf8")),
    real: ["Pass"],
    realDir: resolve(ENGINE_SOURCE, "Renderer"),
    stubSources: {
      "./WebGPUEdgeVisibilityEmitter.js":
        "export const bindEdgePipelinesForPass = () => {};",
      "./WebGPUInvertClassification.js": `
        export const buildInvertClassificationColorAttachment = () => null;
        export const buildInvertClassificationDepthStencilAttachment = () => null;
        export const isInvertClassificationReady = () => false;
        export const getInvertClassificationSampleCount = () => 1;
      `,
      "./WebGPUPointCloudEyeDomeLighting.js": `
        export const prepareWebGPUPointCloudEDLCommands = () => 0;
        export const renderWebGPUPointCloudEDLCommands = () => {};
      `,
      "./WebGPUSceneFBTargetHelpers.js":
        "export const isSceneFBMrtMode = () => false;",
      "./WebGPUSceneRenderer.js": `
        export function executeBatch(cmds, cnt) {
          for (let i = 0; i < cnt; i++) cmds[i].onExec();
        }
        export function executeBatchIndirect() {}
      `,
      "./WebGPUSceneRendererGpuCulling.js":
        "export const executeTwoPhaseTileBatchIndirect = () => {};",
    },
  });

  const host = {
    _edgeFramebuffer: null,
    _edgeTexturesPopulated: false,
    _invertClassStencilReady: false,
    _width: 1280,
    _height: 720,
    _tileIndirectStatus: {},
    _tileIndirectStatusFrame: -1,
    _currentFrustumIndex: 0,
    _resumeScenePass() {},
  };

  const makeBucket = (tileCount, classCount) => {
    const commands = [];
    const indices = [];
    commands[Pass.CESIUM_3D_TILE] = Array.from({ length: tileCount }, () => ({
      onExec: () => executedPasses.push(Pass.CESIUM_3D_TILE),
    }));
    indices[Pass.CESIUM_3D_TILE] = tileCount;
    commands[Pass.CESIUM_3D_TILE_CLASSIFICATION] = Array.from(
      { length: classCount },
      () => ({
        onExec: () => executedPasses.push(Pass.CESIUM_3D_TILE_CLASSIFICATION),
      }),
    );
    indices[Pass.CESIUM_3D_TILE_CLASSIFICATION] = classCount;
    return { commands, indices };
  };

  mod.execute3DTilePasses(host, makeBucket(0, 1), {
    scene: { _frameState: { frameNumber: 1 } },
    context: { device: {}, uniformState: { updatePass() {} } },
    passState: {},
    picking: false,
  });
  assert.deepEqual(executedPasses, []);

  mod.execute3DTilePasses(host, makeBucket(1, 1), {
    scene: { _frameState: { frameNumber: 2 } },
    context: { device: {}, uniformState: { updatePass() {} } },
    passState: {},
    picking: false,
  });
  assert.deepEqual(executedPasses, [
    Pass.CESIUM_3D_TILE,
    Pass.CESIUM_3D_TILE_CLASSIFICATION,
  ]);
});

test("4b-4d. WebGPUGroundPrimitiveRenderer shares device layouts, writes per-instance vertex colors, and resolves _imageSources synchronously", async () => {
  const gpPath = resolve(WEBGPU_DIR, "WebGPUGroundPrimitiveRenderer.js");
  const mod = await bundle({
    path: gpPath,
    source: lf(readFileSync(gpPath, "utf8")),
    real: [
      "WebGPUBuffer",
      "WebGPUDrawCommand",
      "WebGPUGroundPrimitiveInstanceColor",
      "WebGPUTrueInverseProjection",
      "webgpuTypeHelpers",
    ],
    realDir: CORE_PKG_DIR,
    stubSources: {
      "../Pass.js":
        "export default { TERRAIN_CLASSIFICATION: 3, CESIUM_3D_TILE_CLASSIFICATION: 7, CESIUM_3D_TILE_CLASSIFICATION_IGNORE_SHOW: 8 };",
      "../../Scene/SceneMode.js":
        "export default { SCENE2D: 2, SCENE3D: 3, MORPHING: 0 };",
      "../../Shaders/WebGPU/chunks/functions/csm_depthClamp.js":
        "export default 'fn csm_depthClamp(p: vec4<f32>) -> vec4<f32> { return p; }';",
      "../../Shaders/WebGPU/chunks/functions/csm_reverseLogDepth.js":
        "export default '';",
      "../../Shaders/WebGPU/chunks/functions/csm_vertexLogDepth.js":
        "export default '';",
      "../../Shaders/WebGPU/chunks/functions/csm_writeLogDepth.js":
        "export default '';",
      "./WebGPUSceneFBTargetHelpers.js":
        "export const makeSceneFBTargets = (f, opts) => [{ format: f, ...opts }];",
      "./WebGPUBindGroupLayoutHelpers.js": `
        export const Stage = { FRAGMENT: 2, VERTEX_FRAGMENT: 3 };
        export const makeBindGroupLayout = (d, label, entries) => d.createBindGroupLayout({ label, entries });
        export const uniformBuffer = (binding, visibility) => ({ binding, visibility });
        export const sampler = (binding, visibility) => ({ binding, visibility });
        export const texture = (binding, visibility) => ({ binding, visibility });
      `,
      "./WebGPUPickCommandHelpers.js": `
        export const attachPickToColorCommand = () => {};
        export const findFirstGeometryInstancePickId = () => undefined;
      `,
      "./WebGPUClassificationBoundingVolume.js":
        "export const selectClassificationBoundingVolume = () => undefined;",
      "./WebGPUShaderDefines.js":
        "export const ShaderDefine = { LOG_DEPTH: 1 }; export const ShaderSourceId = { GROUND_PRIMITIVE: 1 };",
      "./WebGPUShaderModuleCache.js": `
        export class WebGPUShaderModuleCache {
          constructor(d) { this.d = d; }
          getOrCreate(_id, code, _def, label) { return this.d.createShaderModule({ code, label }); }
        }
      `,
      "./WebGPULogDepth.js":
        "export const isWebGPULogDepthActive = () => false;",
      "./WebGPUFallbackWarning.js":
        "export const warnWebGPUFallbackOnce = () => {};",
      "./WebGPUDepthConfig.js": `
        export const isDeviceReverseZ = () => false;
        export const resolveSceneDepthStencil = (_d, o) => o;
      `,
      "./WebGPUPipelineDescriptorUtils.js":
        "export const descriptorToGPU = (d) => d;",
    },
  });

  // 4b: layout reuse across multiple GroundPrimitives on the same device
  const device = createFakeDevice();
  const r1 = mod.buildGroundPipelineResources(
    device,
    "bgra8unorm",
    "depth24plus-stencil8",
    1,
    false,
  );
  const r2 = mod.buildGroundPipelineResources(
    device,
    "bgra8unorm",
    "depth24plus-stencil8",
    1,
    false,
  );
  assert.equal(device.counts.bindGroupLayouts, 3);
  assert.equal(device.counts.pipelineLayouts, 1);
  assert.equal(r1.bgl, r2.bgl);
  assert.equal(r1.depthSampleBgl, r2.depthSampleBgl);
  assert.equal(r1.frustumStateBgl, r2.frustumStateBgl);
  assert.equal(
    r1.depthSampleColorDescriptor.vertex.buffers[0].arrayStride,
    40,
    "vertex buffer stride must carry posHigh(12)+posLow(12)+vCol(16)=40 bytes",
  );

  // 4d: Image material prefers material._imageSources.image & uploads synchronously for ImageBitmap
  const origIB = globalThis.ImageBitmap;
  class FakeImageBitmap {
    constructor(w, h) {
      this.width = w;
      this.height = h;
      this.closed = false;
    }
    close() {
      this.closed = true;
    }
  }
  globalThis.ImageBitmap = FakeImageBitmap;
  let bmp;
  try {
    bmp = new FakeImageBitmap(16, 16);
    const matState = mod.resolveMaterialState({
      appearance: {
        material: {
          type: "Image",
          uniforms: { image: "../url.png" },
          _imageSources: { image: bmp },
        },
      },
    });
    assert.equal(matState.image, bmp);

    // Trigger synchronous ImageBitmap upload via Image material primitive
    const imgPrim = {
      modelMatrix: Matrix4.IDENTITY,
      appearance: {
        material: {
          type: "Image",
          uniforms: { image: "../url.png", repeat: { x: 1, y: 1 } },
          _imageSources: { image: bmp },
        },
      },
      _webgpuGeometryData: [
        {
          attributes: {
            position3DHigh: { values: new Float32Array([1, 2, 3]) },
            position3DLow: { values: new Float32Array([0, 0, 0]) },
          },
          indices: new Uint16Array([0, 0, 0]),
        },
      ],
    };
    const fsBase = {
      mode: 3,
      morphTime: 1.0,
      passes: { render: true, pick: false },
      camera: { positionWC: new Cartesian3(6378137, 0, 0) },
      context: {
        device,
        scenePipelineFormat: "bgra8unorm",
        depthFormat: "depth24plus-stencil8",
        _msaaSamples: 1,
        drawingBufferWidth: 1280,
        drawingBufferHeight: 720,
        _globeDepthView: {},
        uniformState: {
          view: Matrix4.IDENTITY,
          projection: Matrix4.IDENTITY,
          previousViewProjection: Matrix4.IDENTITY,
          currentFrustum: { x: 0.1, y: 1e8 },
        },
      },
    };
    mod.createWebGPUGroundPrimitiveCommands(imgPrim, fsBase);
    assert.equal(
      device.counts.copiedImages.length,
      1,
      "ImageBitmap must upload synchronously",
    );
    assert.equal(
      bmp.closed,
      false,
      "caller-owned ImageBitmap must not be closed",
    );
  } finally {
    globalThis.ImageBitmap = origIB;
  }

  // 4c: per-instance vertex colors for multi-instance PerInstanceColorAppearance
  const colorAttr = { componentDatatype: ComponentDatatype.UNSIGNED_BYTE };
  const paletteColors = [
    { x: 255, y: 0, z: 0, w: 255 },
    { x: 0, y: 0, z: 255, w: 255 },
  ];
  const uploadedBuffers = [];
  device.queue.writeBuffer = (buf, offset, data) => {
    if (offset === 0 && buf?.label?.startsWith("GroundPrimitive VB")) {
      uploadedBuffers.push(
        new Float32Array(
          data.buffer,
          data.byteOffset,
          data.byteLength / 4,
        ).slice(),
      );
    }
  };

  const fs = {
    mode: 3,
    morphTime: 1.0,
    passes: { render: true, pick: false },
    camera: { positionWC: new Cartesian3(6378137, 0, 0) },
    context: {
      device,
      scenePipelineFormat: "bgra8unorm",
      depthFormat: "depth24plus-stencil8",
      _msaaSamples: 1,
      drawingBufferWidth: 1280,
      drawingBufferHeight: 720,
      _globeDepthView: {},
      uniformState: {
        view: Matrix4.IDENTITY,
        projection: Matrix4.IDENTITY,
        previousViewProjection: Matrix4.IDENTITY,
        currentFrustum: { x: 0.1, y: 1e8 },
      },
    },
  };

  const groundPrim = {
    modelMatrix: Matrix4.IDENTITY,
    _batchTable: {
      _numberOfInstances: 2,
      _attributes: [colorAttr],
      getBatchedAttribute: (idx) => paletteColors[idx],
    },
    _batchTableAttributeIndices: { color: 0 },
    _webgpuGeometryData: [
      {
        attributes: {
          position3DHigh: { values: new Float32Array([1, 2, 3, 4, 5, 6]) },
          position3DLow: { values: new Float32Array([0, 0, 0, 0, 0, 0]) },
          batchId: { values: new Float32Array([0, 1]) },
        },
        indices: new Uint16Array([0, 1, 0]),
      },
    ],
  };
  mod.createWebGPUGroundPrimitiveCommands(groundPrim, fs);
  assert.equal(uploadedBuffers.length, 1);
  // Vertex 0 (batchId=0) -> red (1,0,0,1), Vertex 1 (batchId=1) -> blue (0,0,1,1)
  assert.deepEqual(Array.from(uploadedBuffers[0].slice(6, 10)), [1, 0, 0, 1]);
  assert.deepEqual(Array.from(uploadedBuffers[0].slice(16, 20)), [0, 0, 1, 1]);
});

test("4e. WebGPUGroundPolylineRenderer PolylineGlow reads u.materialColor and glow curve", () => {
  const src = readFileSync(
    resolve(WEBGPU_DIR, "WebGPUGroundPolylineRenderer.js"),
    "utf8",
  );
  assert.ok(
    src.includes(
      "let glowColor = select(baseColor, u.materialColor, u.materialColor.a > 0.0);",
    ),
    "PolylineGlow must read u.materialColor when present",
  );
  assert.ok(
    src.includes("glowPower / max(abs(t - 0.5), 1e-4) - (glowPower / 0.5)"),
    "PolylineGlow must implement PolylineGlowMaterial.glsl core glow",
  );
});

test("5. DepthOfField maps delta->blurDelta, stepSize->stepSize, focalRange=0 sentinel, and WGSL computeDepthBlur", async () => {
  const syncPath = resolve(WEBGPU_DIR, "WebGPUPostProcessConfigSync.ts");
  const syncMod = await bundle({
    path: syncPath,
    source: lf(readFileSync(syncPath, "utf8")),
    real: [],
    realDir: WEBGPU_DIR,
    stubSources: {
      "./WebGPUAmbientOcclusionEffect.js":
        "export const WEBGPU_AO_FULL_SAMPLE_PATTERN = 0;",
      "./WebGPUDepthOfFieldEffect.js": "export {};",
      "./WebGPUHeatShimmerEffect.js": "export {};",
      "./WebGPUColdOpticsEffect.js": "export {};",
      "./WebGPUScreenSpaceFogEffect.js": "export {};",
    },
  });

  const out = {};
  syncMod.readDepthOfFieldConfigInto(
    {
      uniforms: { focalDistance: 87, delta: 1.5, sigma: 3.78, stepSize: 2.46 },
    },
    out,
  );
  assert.equal(out.focalDistance, 87);
  assert.equal(out.focalRange, 0.0);
  assert.equal(out.blurDelta, 1.5);
  assert.equal(out.blurSigma, 3.78);
  assert.equal(out.stepSize, 2.46);

  // Verify DepthOfFieldEffect writes blurDelta & stepSize into blur uniform buffers
  const dofPath = resolve(WEBGPU_DIR, "WebGPUDepthOfFieldEffect.ts");
  const dofMod = await bundle({
    path: dofPath,
    source: lf(readFileSync(dofPath, "utf8")),
    real: ["WebGPUBindGroupLayoutHelpers", "WebGPUBindGroupCache"],
    realDir: CORE_PKG_DIR,
    stubSources: {
      "../../Shaders/WebGPU/PostProcess/DepthOfField.js": "export default '';",
      "../../Shaders/WebGPU/PostProcess/GaussianBlur1D.js":
        "export default '';",
      "./WebGPUPostProcessEffects.js": `
        export const createFullscreenPipelineAsync = () => {};
        export const createTexture = (d, label, w, h) => d.createTexture({ label, size: { width: w, height: h } });
        export const createUniformBuffer = (d, label, arr) => ({ label, data: Array.from(arr), destroy() {} });
        export const executePass = () => {};
      `,
      "./WebGPUPostProcessF16Templates.js":
        "export const resolvePostProcessF16Source = (s) => s;",
      "./WebGPUPerformanceManager.js": "export {};",
    },
  });
  const fx = new dofMod.DepthOfFieldEffect(out);
  fx.initialize(createFakeDevice(), 1280, 720, "bgra8unorm");
  assert.equal(fx._blurHUniforms.data[0], 1.5);
  assert.equal(fx._blurHUniforms.data[1], Math.fround(3.78));
  assert.equal(fx._blurHUniforms.data[3], Math.fround(2.46));
  assert.equal(fx._blurVUniforms.data[0], 1.5);
  assert.equal(fx._blurVUniforms.data[3], Math.fround(2.46));

  const dofWgsl = readFileSync(
    resolve(ENGINE_SOURCE, "Shaders/WebGPU/PostProcess/DepthOfField.wgsl"),
    "utf8",
  );
  assert.ok(dofWgsl.includes("if (focalRange <= 0.0)"));
  assert.ok(dofWgsl.includes("pow(max(f, 0.0), 0.1)"));
});
