/**
 * Manages GPU render pipeline variants and device-shared resource leases for
 * glTF and 3D Tiles Model rendering across groups 0-3 (camera/light, material,
 * skinning/morph/instancing, and shared scene effects).
 *
 * @private
 * @module WebGPUModelPipelineCache
 */

// The topology axis — topology plus stripIndexFormat — has one home. This file
// neither spells those two fields out nor builds the key segment itself.
import { getDeviceRuntimeCapabilities } from "./WebGPUDeviceRuntimeCapabilities.js";
import { shouldPackModelNormalsTangents } from "./WebGPUModelVertexPacking.js";
import {
  MODEL_TOPOLOGY_TRIANGLE_LIST,
  modelTopologyRealizationFrom,
  type ModelTopologyRealization,
} from "./WebGPUModelTopology.js";
import type { WebGPUPipelineConfig } from "./WebGPUDrawCommand.js";
import { getEffectsBindGroupLayout } from "./WebGPUEffectsBindGroup.js";
import { SNAP_PAYLOAD_FORMAT } from "./WebGPUSnapPayload.js";
import { getSceneDepthFormat } from "./WebGPUDepthConfig.js";
import { buildModelMetadataVariantKey } from "./WebGPUModelMetadataVariantKey.js";
import { ShaderDefine, ShaderDefineExt2 } from "./WebGPUShaderDefines.js";
import type {
  WebGPURenderPipelineCache,
  WebGPURenderPipelineDescriptor,
} from "./WebGPURenderPipelineCache.js";
import {
  acquireWebGPUModelDeviceResources,
  getOrCreateWebGPUModelPipelineLayoutCache,
  releaseWebGPUModelDeviceResources,
  type WebGPUModelDeviceResources,
} from "./WebGPUModelDeviceResources.js";
import {
  BGL_FLAG_IMAGERY_DRAPING,
  buildMaterialBGL,
  buildModelPropertyTableEntries,
  buildModelPropertyTextureEntries,
  computeKey,
  MATERIAL_DEFINE_MASK,
  resolveModelSamplerForReader,
  topologyVariantKey,
  type TextureReaderLike,
} from "./WebGPUModelMaterialBGLAndSamplers.js";
import {
  ALPHA_BLEND,
  ALPHA_MASK,
  ALPHA_OPAQUE,
  buildColorPipelineDescriptor,
} from "./WebGPUModelVertexAndColorBuilders.js";
import {
  clampToPickFormat,
  createSnapPipeline,
} from "./WebGPUModelDerivedPipelineBuilders.js";
import {
  assignModelPoolDefaultAliases,
  buildModelOITColorConfig,
  composeModelColorShaderSource,
  getOrCreateModelErrorPipeline,
  getOrCreateModelShaderModule,
} from "./WebGPUModelShaderComposition.js";
import {
  getCaptureVariantPipeline,
  getClassificationVariantPipeline,
  getDepthWriteModelPipeline,
  getOrCreateSharedModelDerivedPipeline,
  getPickHoverVariantPipeline,
  getPickMetadataVariantPipeline,
  getPickPrecisePass1VariantPipeline,
  getPickPrecisePass2VariantPipeline,
  getPickVariantPipeline,
  getSilhouetteColorVariantPipeline,
  getSilhouetteModelVariantPipeline,
  getVelocityVariantPipeline,
  updateModelColorFlag,
  updateModelDiscardGuards,
  updateModelLogDepth,
  updateModelPickLogDepth,
  updateModelSceneFormat,
  updateModelSilhouette,
  updateModelSplit,
  updateModelWaterSceneVolume,
} from "./WebGPUModelVariantStateAndGetters.js";

// Debug-only aggregate counters for the WebGPU model pick-emission path.
interface WebGPUModelPickDebugCounters {
  readyGateSkipsThisFrame: number;
  pickCommandsEmittedThisFrame: number;
  countersFrameNumber: number;
  getPickPipelineCalls: number;
  createPickPipelineWallTimeMs: number;
}

//>>includeStart('debug', pragmas.debug);
const modelPickDebugCounters: WebGPUModelPickDebugCounters = {
  readyGateSkipsThisFrame: 0,
  pickCommandsEmittedThisFrame: 0,
  countersFrameNumber: -1,
  getPickPipelineCalls: 0,
  createPickPipelineWallTimeMs: 0,
};
//>>includeEnd('debug');

function resetModelPickDebugCountersForFrame(frameNumber: number): void {
  //>>includeStart('debug', pragmas.debug);
  modelPickDebugCounters.countersFrameNumber = frameNumber;
  modelPickDebugCounters.readyGateSkipsThisFrame = 0;
  modelPickDebugCounters.pickCommandsEmittedThisFrame = 0;
  //>>includeEnd('debug');
}

function recordModelPickReadyGateSkip(): void {
  //>>includeStart('debug', pragmas.debug);
  modelPickDebugCounters.readyGateSkipsThisFrame++;
  //>>includeEnd('debug');
}

function recordModelPickCommandEmitted(): void {
  //>>includeStart('debug', pragmas.debug);
  modelPickDebugCounters.pickCommandsEmittedThisFrame++;
  //>>includeEnd('debug');
}

function recordGetPickPipelineCall(): void {
  //>>includeStart('debug', pragmas.debug);
  modelPickDebugCounters.getPickPipelineCalls++;
  //>>includeEnd('debug');
}

function recordCreatePickPipelineWallTime(elapsedMs: number): void {
  //>>includeStart('debug', pragmas.debug);
  modelPickDebugCounters.createPickPipelineWallTimeMs += elapsedMs;
  //>>includeEnd('debug');
}

function getModelPickDebugCounters(): WebGPUModelPickDebugCounters | undefined {
  //>>includeStart('debug', pragmas.debug);
  return { ...modelPickDebugCounters };
  //>>includeEnd('debug');
  return undefined;
}

export {
  getModelPickDebugCounters,
  recordCreatePickPipelineWallTime,
  recordGetPickPipelineCall,
  recordModelPickCommandEmitted,
  recordModelPickReadyGateSkip,
  resetModelPickDebugCountersForFrame,
};
export type { WebGPUModelPickDebugCounters };

/**
 * WebGPUModelPipelineCache manages GPU pipeline variants for Model rendering.
 */
class WebGPUModelPipelineCache {
  declare _device: GPUDevice;
  declare _resourceGeneration: number;
  declare _presentationFormat: GPUTextureFormat;
  declare _pickFormat: GPUTextureFormat;
  declare _depthFormat: GPUTextureFormat;
  declare _sampleCount: number;
  declare _sceneFormatGeneration: number;
  declare _lifecycleEpoch: number;
  declare _pipelines: Map<string | number, GPURenderPipeline>;
  declare _centralPipelineCache: WebGPURenderPipelineCache | null;
  declare _pendingColorPipelines: Map<
    string | number,
    Promise<GPURenderPipeline>
  >;
  declare _errorShaderModule: GPUShaderModule | null;
  declare _errorPipelines: Map<string | number, GPURenderPipeline>;
  declare _errorSwapGeneration: number;
  declare _pickPipelines: Map<string | number, GPURenderPipeline>;
  declare _snapPipelines: Map<string | number, GPURenderPipeline>;
  declare _depthWritePipelines: Map<string | number, GPURenderPipeline>;
  declare _velocityPipelines: Map<string | number, GPURenderPipeline>;
  declare _classificationPipelines: Map<string | number, GPURenderPipeline>;
  declare _silhouetteModelPipelines: Map<string | number, GPURenderPipeline>;
  declare _silhouetteColorPipelines: Map<string | number, GPURenderPipeline>;
  declare _pickHoverPipelines: Map<string | number, GPURenderPipeline>;
  declare _pickPrecisePass1Pipelines: Map<string | number, GPURenderPipeline>;
  declare _pickPrecisePass2Pipelines: Map<string | number, GPURenderPipeline>;
  declare _capturePipelines: Map<string | number, GPURenderPipeline>;
  declare _pickMetadataPipelines: Map<string | number, GPURenderPipeline>;
  declare _cameraBGL: GPUBindGroupLayout;
  declare _instanceBGL: GPUBindGroupLayout;
  declare _effectsBGL: GPUBindGroupLayout;
  declare _modelDeviceResources: WebGPUModelDeviceResources | null;
  declare _materialBGLCache: Map<number, GPUBindGroupLayout>;
  declare _pipelineLayoutCache: Map<number, GPUPipelineLayout>;
  declare _shaderModuleCache: Map<string | number, GPUShaderModule>;
  declare _metadataShaderModuleCache: Map<string | number, GPUShaderModule>;
  declare _metadataWGSL: string;
  declare _metadataClassHash: number;
  declare _metadataMatTransport: boolean;
  declare _metadataPickWGSL: string;
  declare _metadataPickClassHash: number;
  declare _customShaderWGSL: string;
  declare _customShaderClassHash: number;
  declare _primitiveTopology: ModelTopologyRealization;
  declare _logDepthEnabled: boolean;
  declare _pickLogDepthEnabled: boolean;
  declare _splitEnabled: boolean;
  declare _modelColorEnabled: boolean;
  declare _silhouetteEnabled: boolean;
  declare _waterSceneVolumeEnabled: boolean;
  declare _modelDefinesExt2: number;
  declare _allowClipping: boolean;
  declare _allowBatchDiscard: boolean;
  declare _materialBGL_basic: GPUBindGroupLayout;
  declare _pipelineLayout_basic: GPUPipelineLayout;
  declare _shaderModule_basic: GPUShaderModule | null;
  declare _materialBGL: GPUBindGroupLayout;
  declare _pipelineLayout: GPUPipelineLayout;
  declare _shaderModule: GPUShaderModule | null;
  declare _defaultWhiteTexture: GPUTexture;
  declare _defaultWhiteTextureView: GPUTextureView;
  declare _defaultNormalTexture: GPUTexture;
  declare _defaultNormalTextureView: GPUTextureView;
  declare _defaultBlackTexture: GPUTexture;
  declare _defaultBlackTextureView: GPUTextureView;
  declare _defaultSampler: GPUSampler;
  declare _defaultIBLCubemap: GPUTexture;
  declare _defaultIBLCubemapView: GPUTextureView;
  declare _defaultIBLSampler: GPUSampler;
  declare _defaultSHBuffer: GPUBuffer;
  declare _defaultBrdfLut: GPUTexture;
  declare _defaultBrdfLutView: GPUTextureView;
  declare _defaultBrdfLutSampler: GPUSampler;
  declare _defaultPropertyTexture: GPUTexture;
  declare _defaultPropertyTextureView: GPUTextureView;
  declare _propertyTextureSampler: GPUSampler;
  declare _samplerCache: Map<string, GPUSampler>;
  declare _defaultNormalBuffer: GPUBuffer;
  declare _defaultTangentBuffer: GPUBuffer;
  declare _defaultUVBuffer: GPUBuffer;
  declare _defaultColorBuffer: GPUBuffer;
  declare _defaultJointsBuffer: GPUBuffer;
  declare _defaultWeightsBuffer: GPUBuffer;
  declare _defaultFeatureIdBuffer: GPUBuffer;
  declare _defaultJointBuffer: GPUBuffer;
  declare _defaultMorphDeltaBuffer: GPUBuffer;
  declare _defaultMorphWeightBuffer: GPUBuffer;
  declare _defaultInstancingBuffer: GPUBuffer;
  declare _defaultVectorDataBuffer: GPUBuffer;
  declare _defaultOutlineBuffer: GPUBuffer;
  declare _defaultInstanceBG: GPUBindGroup;
  declare _defaultFeatureUniformBuffer: GPUBuffer;
  declare _defaultFeatureIdEntries: () => GPUBindGroupEntry[];

  declare static ALPHA_OPAQUE: number;
  declare static ALPHA_MASK: number;
  declare static ALPHA_BLEND: number;
  declare maybeUpdateForLogDepth: typeof updateModelLogDepth;
  declare maybeUpdateForPickLogDepth: typeof updateModelPickLogDepth;
  declare maybeUpdateForSplit: typeof updateModelSplit;
  declare maybeUpdateForModelColor: typeof updateModelColorFlag;
  declare maybeUpdateForSilhouette: typeof updateModelSilhouette;
  declare maybeUpdateForWaterSceneVolume: typeof updateModelWaterSceneVolume;
  declare maybeUpdateForDiscardGuards: typeof updateModelDiscardGuards;
  declare maybeUpdateForSceneFormat: typeof updateModelSceneFormat;
  declare getDepthWritePipeline: typeof getDepthWriteModelPipeline;
  declare getSilhouetteModelPipeline: typeof getSilhouetteModelVariantPipeline;
  declare getSilhouetteColorPipeline: typeof getSilhouetteColorVariantPipeline;
  declare getPickMetadataPipeline: typeof getPickMetadataVariantPipeline;
  declare getPickHoverPipeline: typeof getPickHoverVariantPipeline;
  declare getPickPrecisePass1Pipeline: typeof getPickPrecisePass1VariantPipeline;
  declare getPickPrecisePass2Pipeline: typeof getPickPrecisePass2VariantPipeline;
  declare getVelocityPipeline: typeof getVelocityVariantPipeline;
  declare getClassificationPipeline: typeof getClassificationVariantPipeline;
  declare getCapturePipeline: typeof getCaptureVariantPipeline;

  constructor(
    device: GPUDevice,
    presentationFormat: GPUTextureFormat,
    depthFormat: GPUTextureFormat,
    centralPipelineCache: WebGPURenderPipelineCache | null = null,
    resourceGeneration = 0,
  ) {
    this._device = device;
    this._resourceGeneration = resourceGeneration;
    this._centralPipelineCache = centralPipelineCache;
    this._pendingColorPipelines = new Map();
    this._presentationFormat = presentationFormat;
    this._pickFormat = clampToPickFormat(presentationFormat);
    this._depthFormat = depthFormat || getSceneDepthFormat(device);
    this._allowClipping = true;
    this._allowBatchDiscard = true;
    this._sampleCount = 1;
    this._sceneFormatGeneration = -1;
    this._lifecycleEpoch = 0;
    this._pipelines = new Map();
    this._errorShaderModule = null;
    this._errorPipelines = new Map();
    this._errorSwapGeneration = 0;
    this._pickPipelines = new Map();
    this._snapPipelines = new Map();
    this._depthWritePipelines = new Map();
    this._velocityPipelines = new Map();
    this._classificationPipelines = new Map();
    this._silhouetteModelPipelines = new Map();
    this._silhouetteColorPipelines = new Map();
    this._pickHoverPipelines = new Map();
    this._pickPrecisePass1Pipelines = new Map();
    this._pickPrecisePass2Pipelines = new Map();
    this._capturePipelines = new Map();
    this._pickMetadataPipelines = new Map();

    const modelDeviceResources = acquireWebGPUModelDeviceResources(
      device,
      resourceGeneration,
    );
    this._modelDeviceResources = modelDeviceResources;
    this._cameraBGL = modelDeviceResources.cameraBGL;
    this._instanceBGL = modelDeviceResources.instanceBGL;
    try {
      this._effectsBGL = getEffectsBindGroupLayout(device);
      this._materialBGLCache = modelDeviceResources.materialBGLCache;
      this._pipelineLayoutCache = getOrCreateWebGPUModelPipelineLayoutCache(
        modelDeviceResources,
        this._effectsBGL,
      );
      this._shaderModuleCache = new Map();
      this._metadataShaderModuleCache = new Map();
      this._metadataWGSL = "";
      this._metadataClassHash = 0;
      this._metadataMatTransport = false;
      this._metadataPickWGSL = "";
      this._metadataPickClassHash = 0;
      this._customShaderWGSL = "";
      this._customShaderClassHash = 0;
      this._primitiveTopology = MODEL_TOPOLOGY_TRIANGLE_LIST;
      this._logDepthEnabled = false;
      this._pickLogDepthEnabled = false;
      this._splitEnabled = false;
      this._modelColorEnabled = false;
      this._silhouetteEnabled = false;
      this._waterSceneVolumeEnabled = false;
      this._modelDefinesExt2 = 0;
      this._materialBGL_basic = this._getOrCreateMaterialBGL(0);
      this._pipelineLayout_basic = this._getOrCreatePipelineLayout(0);
      this._shaderModule_basic = null;
      this._materialBGL = this._getOrCreateMaterialBGL(
        ShaderDefine.MODEL_HAS_KHR_TEXTURES,
      );
      this._pipelineLayout = this._getOrCreatePipelineLayout(
        ShaderDefine.MODEL_HAS_KHR_TEXTURES,
      );
      this._shaderModule = null;
    } catch (error) {
      try {
        releaseWebGPUModelDeviceResources(
          device,
          resourceGeneration,
          modelDeviceResources,
        );
      } catch {
        // Preserve the construction failure.
      } finally {
        this._modelDeviceResources = null;
      }
      throw error;
    }

    assignModelPoolDefaultAliases(this, modelDeviceResources);
  }

  _packNormalsTangents(): boolean {
    const device = this._device;
    const packNormalsTangents =
      getDeviceRuntimeCapabilities(device).snorm1010102;
    return shouldPackModelNormalsTangents(device, packNormalsTangents);
  }

  _normalizeMaterialDefines(materialDefines: number) {
    return ((materialDefines | 0) & MATERIAL_DEFINE_MASK) >>> 0;
  }

  _materialBGLKey(materialDefines: number) {
    const base = this._normalizeMaterialDefines(materialDefines);
    const hasImg =
      (this._modelDefinesExt2 & ShaderDefineExt2.MODEL_HAS_IMAGERY_DRAPING) !==
      0;
    return (hasImg ? base | BGL_FLAG_IMAGERY_DRAPING : base) >>> 0;
  }

  _getOrCreateMaterialBGL(materialDefines: number) {
    const key = this._materialBGLKey(materialDefines);
    let layout = this._materialBGLCache.get(key);
    if (layout) {
      return layout;
    }
    layout = buildMaterialBGL(this._device, key);
    this._materialBGLCache.set(key, layout);
    return layout;
  }

  _getOrCreatePipelineLayout(materialDefines: number) {
    const key = this._materialBGLKey(materialDefines);
    let layout = this._pipelineLayoutCache.get(key);
    if (layout) {
      return layout;
    }
    const variantHex = `0x${key.toString(16)}`;
    layout = this._device.createPipelineLayout({
      label: `Model PBR PipelineLayout [defines=${variantHex}]`,
      bindGroupLayouts: [
        this._cameraBGL,
        this._getOrCreateMaterialBGL(materialDefines),
        this._instanceBGL,
        this._effectsBGL,
      ],
    });
    this._pipelineLayoutCache.set(key, layout);
    return layout;
  }

  _composeColorSource(
    materialDefines: number,
    pickLogOverride?: boolean,
    definesExt2?: number,
  ) {
    return composeModelColorShaderSource(
      this,
      materialDefines,
      ShaderDefine.LOG_DEPTH,
      pickLogOverride,
      definesExt2,
    );
  }

  _getOrCreateShaderModule(
    materialDefines: number,
    pickLogOverride?: boolean,
    definesExt2?: number,
  ) {
    return getOrCreateModelShaderModule(
      this,
      materialDefines,
      ShaderDefine.LOG_DEPTH,
      pickLogOverride,
      definesExt2,
    );
  }

  getOITColorConfig(
    alphaMode: number,
    doubleSided: boolean,
    materialDefines: number,
    frontFace?: GPUFrontFace,
  ): { shaderCode: string; pipelineConfig: WebGPUPipelineConfig } | null {
    return buildModelOITColorConfig(
      this,
      alphaMode,
      doubleSided,
      materialDefines,
      ShaderDefine.LOG_DEPTH,
      frontFace,
    );
  }

  setMetadataWGSL(wgsl: string, classHash: number, matTransport?: boolean) {
    this._metadataWGSL = wgsl ?? "";
    this._metadataClassHash = (classHash | 0) >>> 0;
    this._metadataMatTransport = matTransport === true;
  }

  clearMetadataWGSL() {
    this._metadataWGSL = "";
    this._metadataClassHash = 0;
    this._metadataMatTransport = false;
  }

  _metadataSlotMode(md: number) {
    if ((md & ShaderDefine.MODEL_HAS_METADATA) === 0) {
      return 0;
    }
    return this._metadataMatTransport === true ? 2 : 1;
  }

  setModelDefinesExt2(definesExt2: number) {
    this._modelDefinesExt2 = definesExt2 >>> 0;
  }

  _metadataVariantKey(key: number | string, md: number): number | string {
    const baseKey = buildModelMetadataVariantKey(
      key,
      md,
      this._metadataSlotMode(md),
      this._metadataClassHash,
      this._customShaderClassHash,
    );
    const ext2 = this._modelDefinesExt2 >>> 0;
    return ext2 !== 0 ? `${baseKey}|ext2:${ext2}` : baseKey;
  }

  setMetadataPickWGSL(wgsl: string, classHash: number) {
    this._metadataPickWGSL = wgsl ?? "";
    this._metadataPickClassHash = (classHash | 0) >>> 0;
  }

  clearMetadataPickWGSL() {
    this._metadataPickWGSL = "";
    this._metadataPickClassHash = 0;
  }

  setCustomShaderWGSL(wgsl: string, classHash: number) {
    this._customShaderWGSL = wgsl ?? "";
    this._customShaderClassHash = (classHash | 0) >>> 0;
  }

  clearCustomShaderWGSL() {
    this._customShaderWGSL = "";
    this._customShaderClassHash = 0;
  }

  setPrimitiveTopology(topology: string, stripIndexFormat?: string) {
    this._primitiveTopology = modelTopologyRealizationFrom(
      topology,
      stripIndexFormat,
    );
  }

  getOrCreateMaterialBGL(materialDefines: number) {
    return this._getOrCreateMaterialBGL(materialDefines);
  }

  getOrCreatePipelineLayout(materialDefines: number) {
    return this._getOrCreatePipelineLayout(materialDefines);
  }

  getPipeline(
    alphaMode: number,
    doubleSided: boolean,
    materialDefines: number,
    frontFace?: GPUFrontFace,
    stamp3DTileStencil: boolean = false,
  ): GPURenderPipeline | null {
    const md = this._normalizeMaterialDefines(materialDefines);
    const topology = this._primitiveTopology;
    const baseKey = this._metadataVariantKey(
      topologyVariantKey(computeKey(alphaMode, doubleSided, md), topology),
      md,
    );
    const key = `${frontFace === "cw" ? `${baseKey}|ff:cw` : baseKey}${stamp3DTileStencil ? "|st3d:1" : ""}`;
    const cached = this._pipelines.get(key);
    if (cached) {
      return cached;
    }
    if (this._pendingColorPipelines.has(key)) {
      return null;
    }

    const hasTexCoord1 = (md & ShaderDefine.MODEL_HAS_TEXCOORD_1) !== 0;
    const hasFeatureId0 = (md & ShaderDefine.MODEL_HAS_FEATURE_ID_0) !== 0;
    const metadataSlotMode = this._metadataSlotMode(md);
    const raw = buildColorPipelineDescriptor(
      this._getOrCreateShaderModule(md),
      this._getOrCreatePipelineLayout(md),
      this._presentationFormat,
      this._depthFormat,
      alphaMode,
      doubleSided,
      false,
      hasTexCoord1,
      hasFeatureId0,
      this._sampleCount,
      metadataSlotMode,
      topology,
      this._device,
      this._allowClipping,
      this._allowBatchDiscard,
      this._packNormalsTangents(),
      frontFace,
      stamp3DTileStencil,
    );

    return this._trackPendingColorPipeline(raw, key, md, topology);
  }

  _trackPendingColorPipeline(
    raw: GPURenderPipelineDescriptor,
    key: string | number,
    md: number,
    topology: ModelTopologyRealization,
  ): GPURenderPipeline | null {
    const kickPending = (
      buildPromise: () => Promise<GPURenderPipeline>,
    ): null => {
      if (!this._pendingColorPipelines.has(key)) {
        const kickGeneration = this._sceneFormatGeneration;
        const kickLifecycleEpoch = this._lifecycleEpoch;
        const pendingPipeline = buildPromise();
        this._pendingColorPipelines.set(key, pendingPipeline);
        pendingPipeline
          .then((p) => {
            if (this._pendingColorPipelines.get(key) !== pendingPipeline) {
              return;
            }
            this._pendingColorPipelines.delete(key);
            if (
              this._sceneFormatGeneration === kickGeneration &&
              this._lifecycleEpoch === kickLifecycleEpoch
            ) {
              this._pipelines.set(key, p);
            }
          })
          .catch((error: unknown) => {
            if (this._pendingColorPipelines.get(key) !== pendingPipeline) {
              return;
            }
            this._pendingColorPipelines.delete(key);
            if (
              this._sceneFormatGeneration === kickGeneration &&
              this._lifecycleEpoch === kickLifecycleEpoch
            ) {
              const msg =
                error instanceof Error
                  ? error.message
                  : String(error ?? "async");
              console.error(
                `[CesiumJS:webgpu] Model PBR pipeline creation failed (${msg}); substituting flat-magenta error pipeline`,
              );
              this._pipelines.set(
                key,
                this._getOrCreateErrorPipeline(md, topology),
              );
              this._errorSwapGeneration++;
            }
          });
      }
      return null;
    };

    const central = this._centralPipelineCache;
    if (central) {
      const centralDesc: WebGPURenderPipelineDescriptor = {
        name: `${raw.label}|${key}|ld=${this._logDepthEnabled === true ? 1 : 0}${this._waterSceneVolumeEnabled === true ? "|wsv=1" : ""}`,
        layout: raw.layout as GPUPipelineLayout,
        vertex: raw.vertex as WebGPURenderPipelineDescriptor["vertex"],
        fragment: raw.fragment as WebGPURenderPipelineDescriptor["fragment"],
        primitive: raw.primitive,
        depthStencil: raw.depthStencil,
        multisample: raw.multisample,
      };
      const sync = central.getPipelineSync(centralDesc);
      if (sync) {
        this._pipelines.set(key, sync);
        this._pendingColorPipelines.delete(key);
        return sync;
      }
      return kickPending(() => central.getPipeline(centralDesc));
    }

    if (typeof this._device.createRenderPipelineAsync === "function") {
      return kickPending(() => this._device.createRenderPipelineAsync(raw));
    }

    const validationEpoch = this._lifecycleEpoch;
    this._device.pushErrorScope("validation");
    const built = this._device.createRenderPipeline(raw);
    this._device.popErrorScope().then((error) => {
      if (error && this._lifecycleEpoch === validationEpoch) {
        console.error(
          `[CesiumJS:webgpu] Model PBR pipeline creation failed (${error.message}); substituting flat-magenta error pipeline`,
        );
        this._pipelines.set(key, this._getOrCreateErrorPipeline(md, topology));
        this._errorSwapGeneration++;
      }
    });
    this._pipelines.set(key, built);
    return built;
  }

  _getOrCreateErrorPipeline(
    md: number,
    topology: ModelTopologyRealization = MODEL_TOPOLOGY_TRIANGLE_LIST,
  ) {
    return getOrCreateModelErrorPipeline(this, md, topology);
  }

  getPickPipeline(
    alphaMode: number,
    doubleSided: boolean,
    materialDefines: number,
    frontFace?: GPUFrontFace,
  ) {
    //>>includeStart('debug', pragmas.debug);
    recordGetPickPipelineCall();
    //>>includeEnd('debug');
    return getPickVariantPipeline.call(
      this,
      alphaMode,
      doubleSided,
      materialDefines,
      recordCreatePickPipelineWallTime,
      frontFace,
    );
  }

  getSnapPipeline(
    alphaMode: number,
    doubleSided: boolean,
    materialDefines: number,
    frontFace?: GPUFrontFace,
  ) {
    const md = this._normalizeMaterialDefines(materialDefines);
    const topology = this._primitiveTopology;
    const baseKey = this._metadataVariantKey(
      topologyVariantKey(computeKey(alphaMode, doubleSided, md), topology),
      md,
    );
    const key = frontFace === "cw" ? `${baseKey}|ff:cw` : baseKey;
    let pipeline = this._snapPipelines.get(key);
    if (pipeline) {
      return pipeline;
    }

    const mod = this._getOrCreateShaderModule(md, this._pickLogDepthEnabled);
    const layout = this._getOrCreatePipelineLayout(md);
    const packNT = this._packNormalsTangents();
    const sharedKey = `snap|${SNAP_PAYLOAD_FORMAT}|${this._depthFormat}|${this._pickLogDepthEnabled ? 1 : 0}|${this._allowClipping ? 1 : 0}|${this._allowBatchDiscard ? 1 : 0}|${packNT ? 1 : 0}|${key}`;
    pipeline = getOrCreateSharedModelDerivedPipeline(
      mod,
      layout,
      sharedKey,
      () =>
        createSnapPipeline(
          this._device,
          mod,
          layout,
          SNAP_PAYLOAD_FORMAT,
          this._depthFormat,
          alphaMode,
          doubleSided,
          (md & ShaderDefine.MODEL_HAS_TEXCOORD_1) !== 0,
          (md & ShaderDefine.MODEL_HAS_FEATURE_ID_0) !== 0,
          this._metadataSlotMode(md),
          topology,
          this._pickLogDepthEnabled,
          this._allowClipping,
          this._allowBatchDiscard,
          packNT,
          frontFace,
        ),
    ).pipeline;
    this._snapPipelines.set(key, pipeline);
    return pipeline;
  }

  get cameraBGL() {
    return this._cameraBGL;
  }

  get materialBGL() {
    return this._materialBGL;
  }

  get materialBGL_basic() {
    return this._materialBGL_basic;
  }

  get pipelineLayout_basic() {
    return this._pipelineLayout_basic;
  }

  get shaderModule_basic() {
    return (this._shaderModule_basic ??= this._getOrCreateShaderModule(0));
  }

  get defaultWhiteTexture() {
    return this._defaultWhiteTexture;
  }

  get defaultNormalTexture() {
    return this._defaultNormalTexture;
  }

  get defaultBlackTexture() {
    return this._defaultBlackTexture;
  }

  getDefaultTextureView(texture: GPUTexture) {
    if (texture === this._defaultWhiteTexture) {
      return this._defaultWhiteTextureView;
    }
    if (texture === this._defaultNormalTexture) {
      return this._defaultNormalTextureView;
    }
    if (texture === this._defaultBlackTexture) {
      return this._defaultBlackTextureView;
    }
    return texture.createView();
  }

  get defaultSampler() {
    return this._defaultSampler;
  }

  getSamplerForReader(textureReader: TextureReaderLike) {
    return resolveModelSamplerForReader(
      this._device,
      this._defaultSampler,
      this._samplerCache,
      textureReader,
    );
  }

  get defaultNormalBuffer() {
    return this._defaultNormalBuffer;
  }

  get defaultTangentBuffer() {
    return this._defaultTangentBuffer;
  }

  get defaultUVBuffer() {
    return this._defaultUVBuffer;
  }

  get defaultColorBuffer() {
    return this._defaultColorBuffer;
  }

  get defaultJointsBuffer() {
    return this._defaultJointsBuffer;
  }

  get defaultWeightsBuffer() {
    return this._defaultWeightsBuffer;
  }

  get defaultFeatureIdBuffer() {
    return this._defaultFeatureIdBuffer;
  }

  get defaultIBLCubemapView() {
    return this._defaultIBLCubemapView;
  }

  get defaultIBLSampler() {
    return this._defaultIBLSampler;
  }

  get defaultSHBuffer() {
    return this._defaultSHBuffer;
  }

  get defaultBrdfLutView() {
    return this._defaultBrdfLutView;
  }

  get defaultBrdfLutSampler() {
    return this._defaultBrdfLutSampler;
  }

  get defaultPropertyTextureView() {
    return this._defaultPropertyTextureView;
  }

  get defaultPropertyTexture() {
    return this._defaultPropertyTexture;
  }

  get propertyTextureSampler() {
    return this._propertyTextureSampler;
  }

  propertyTextureEntries(realEntries?: GPUBindGroupEntry[]) {
    return buildModelPropertyTextureEntries(
      this._defaultPropertyTextureView,
      this._propertyTextureSampler,
      realEntries,
    );
  }

  propertyTableEntries(realEntries?: GPUBindGroupEntry[]) {
    return buildModelPropertyTableEntries(
      this._defaultPropertyTextureView,
      this._propertyTextureSampler,
      realEntries,
    );
  }

  defaultFeatureIdEntries() {
    return this._defaultFeatureIdEntries();
  }

  get instanceBGL() {
    return this._instanceBGL;
  }

  get defaultInstanceBindGroup() {
    return this._defaultInstanceBG;
  }

  get defaultJointBuffer() {
    return this._defaultJointBuffer;
  }
  get defaultMorphDeltaBuffer() {
    return this._defaultMorphDeltaBuffer;
  }
  get defaultMorphWeightBuffer() {
    return this._defaultMorphWeightBuffer;
  }
  get defaultInstancingBuffer() {
    return this._defaultInstancingBuffer;
  }
  get defaultVectorDataBuffer() {
    return this._defaultVectorDataBuffer;
  }
  get defaultOutlineBuffer() {
    return this._defaultOutlineBuffer;
  }

  destroy() {
    this._lifecycleEpoch++;
    this._pipelines.clear();
    this._pendingColorPipelines.clear();
    this._pickPipelines.clear();
    this._snapPipelines.clear();
    this._errorPipelines.clear();
    this._depthWritePipelines.clear();
    this._velocityPipelines.clear();
    this._classificationPipelines.clear();
    this._silhouetteModelPipelines.clear();
    this._silhouetteColorPipelines.clear();
    this._pickHoverPipelines.clear();
    this._pickPrecisePass1Pipelines.clear();
    this._pickPrecisePass2Pipelines.clear();
    this._capturePipelines.clear();
    this._pickMetadataPipelines.clear();
    this._shaderModuleCache.clear();
    this._metadataShaderModuleCache.clear();
    this._errorShaderModule = null;
    if (this._modelDeviceResources) {
      try {
        releaseWebGPUModelDeviceResources(
          this._device,
          this._resourceGeneration,
          this._modelDeviceResources,
        );
      } finally {
        this._modelDeviceResources = null;
      }
    }
  }
}

for (const [key, method] of Object.entries({
  maybeUpdateForLogDepth: updateModelLogDepth,
  maybeUpdateForPickLogDepth: updateModelPickLogDepth,
  maybeUpdateForSplit: updateModelSplit,
  maybeUpdateForModelColor: updateModelColorFlag,
  maybeUpdateForSilhouette: updateModelSilhouette,
  maybeUpdateForWaterSceneVolume: updateModelWaterSceneVolume,
  maybeUpdateForDiscardGuards: updateModelDiscardGuards,
  maybeUpdateForSceneFormat: updateModelSceneFormat,
  getDepthWritePipeline: getDepthWriteModelPipeline,
  getSilhouetteModelPipeline: getSilhouetteModelVariantPipeline,
  getSilhouetteColorPipeline: getSilhouetteColorVariantPipeline,
  getPickMetadataPipeline: getPickMetadataVariantPipeline,
  getPickHoverPipeline: getPickHoverVariantPipeline,
  getPickPrecisePass1Pipeline: getPickPrecisePass1VariantPipeline,
  getPickPrecisePass2Pipeline: getPickPrecisePass2VariantPipeline,
  getVelocityPipeline: getVelocityVariantPipeline,
  getClassificationPipeline: getClassificationVariantPipeline,
  getCapturePipeline: getCaptureVariantPipeline,
})) {
  Object.defineProperty(WebGPUModelPipelineCache.prototype, key, {
    value: method,
    enumerable: false,
    writable: true,
    configurable: true,
  });
}

// Export alpha mode constants for use by WebGPUModelRenderer
WebGPUModelPipelineCache.ALPHA_OPAQUE = ALPHA_OPAQUE;
WebGPUModelPipelineCache.ALPHA_MASK = ALPHA_MASK;
WebGPUModelPipelineCache.ALPHA_BLEND = ALPHA_BLEND;

export default WebGPUModelPipelineCache;
