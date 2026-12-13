/// <reference types="@webgpu/types" />
import {
  clampToPickFormat,
  createCapturePipeline,
  createClassificationPipeline,
  createPickHoverPipeline,
  createPickMetadataPipeline,
  createPickPipeline,
  createPickPrecisePass1Pipeline,
  createPickPrecisePass2Pipeline,
  createVelocityPipeline,
} from "./WebGPUModelDerivedPipelineBuilders.js";
import {
  computeKey,
  topologyVariantKey,
} from "./WebGPUModelMaterialBGLAndSamplers.js";
import type { ModelTopologyRealization } from "./WebGPUModelTopology.js";
import {
  ALPHA_BLEND,
  createPipeline,
  createSilhouetteColorPipeline,
  createSilhouetteModelPipeline,
} from "./WebGPUModelVertexAndColorBuilders.js";
import { ShaderDefine, ShaderDefineExt2 } from "./WebGPUShaderDefines.js";

export interface SceneFormatContext {
  _scenePipelineFormatGeneration?: number;
  scenePipelineFormat?: GPUTextureFormat;
  pickPipelineFormat?: GPUTextureFormat;
  depthFormat?: GPUTextureFormat;
  _msaaSamples?: number;
}

export interface ModelPipelineVariantHost {
  _device: GPUDevice;
  _presentationFormat: GPUTextureFormat;
  _pickFormat: GPUTextureFormat;
  _depthFormat: GPUTextureFormat;
  _sampleCount: number;
  _sceneFormatGeneration: number;
  _lifecycleEpoch: number;
  _errorSwapGeneration: number;
  _pipelines: Map<string | number, GPURenderPipeline>;
  _pendingColorPipelines: Map<string | number, Promise<GPURenderPipeline>>;
  _pickPipelines: Map<string | number, GPURenderPipeline>;
  _snapPipelines: Map<string | number, GPURenderPipeline>;
  _depthWritePipelines: Map<string | number, GPURenderPipeline>;
  _velocityPipelines: Map<string | number, GPURenderPipeline>;
  _classificationPipelines: Map<string | number, GPURenderPipeline>;
  _silhouetteModelPipelines: Map<string | number, GPURenderPipeline>;
  _silhouetteColorPipelines: Map<string | number, GPURenderPipeline>;
  _pickHoverPipelines: Map<string | number, GPURenderPipeline>;
  _pickPrecisePass1Pipelines: Map<string | number, GPURenderPipeline>;
  _pickPrecisePass2Pipelines: Map<string | number, GPURenderPipeline>;
  _capturePipelines: Map<string | number, GPURenderPipeline>;
  _pickMetadataPipelines: Map<string | number, GPURenderPipeline>;
  _primitiveTopology: ModelTopologyRealization;
  _metadataPickClassHash: number;
  _logDepthEnabled: boolean;
  _pickLogDepthEnabled: boolean;
  _splitEnabled: boolean;
  _modelColorEnabled: boolean;
  _silhouetteEnabled: boolean;
  _waterSceneVolumeEnabled: boolean;
  _allowClipping: boolean;
  _allowBatchDiscard: boolean;
  _shaderModule_basic: GPUShaderModule | null;
  _shaderModule: GPUShaderModule | null;
  _normalizeMaterialDefines(materialDefines: number): number;
  _metadataSlotMode(md: number): number;
  _metadataVariantKey(key: number | string, md: number): number | string;
  _getOrCreateShaderModule(
    materialDefines: number,
    pickLogOverride?: boolean,
    definesExt2?: number,
  ): GPUShaderModule;
  _getOrCreatePipelineLayout(materialDefines: number): GPUPipelineLayout;
  _getOrCreateErrorPipeline(
    md: number,
    topology?: ModelTopologyRealization,
  ): GPURenderPipeline;
  _packNormalsTangents(): boolean;
  getPickPipeline(
    alphaMode: number,
    doubleSided: boolean,
    materialDefines: number,
    frontFace?: GPUFrontFace,
  ): GPURenderPipeline;
}

function clearAllOnScreenModelPipelines(
  this: ModelPipelineVariantHost,
  refreshEagerModules: boolean,
): void {
  this._lifecycleEpoch++;
  this._pipelines?.clear();
  this._pendingColorPipelines?.clear();
  if (this._pickPipelines && this._snapPipelines) {
    this._pickPipelines.clear();
    this._snapPipelines.clear();
  }
  this._depthWritePipelines?.clear();
  this._velocityPipelines?.clear();
  this._classificationPipelines?.clear();
  this._silhouetteModelPipelines?.clear();
  this._silhouetteColorPipelines?.clear();
  this._pickHoverPipelines?.clear();
  this._pickPrecisePass1Pipelines?.clear();
  this._pickPrecisePass2Pipelines?.clear();
  this._pickMetadataPipelines?.clear();
  if (refreshEagerModules && this._device) {
    this._shaderModule_basic = null;
    this._shaderModule = null;
  }
}

export function updateModelLogDepth(
  this: ModelPipelineVariantHost,
  active: boolean,
): boolean {
  const enabled = active === true;
  if (this._logDepthEnabled === enabled) {
    return false;
  }
  this._logDepthEnabled = enabled;
  clearAllOnScreenModelPipelines.call(this, true);
  return true;
}

export function updateModelPickLogDepth(
  this: ModelPipelineVariantHost,
  active: boolean,
): boolean {
  const enabled = active === true;
  if (this._pickLogDepthEnabled === enabled) {
    return false;
  }
  this._pickLogDepthEnabled = enabled;
  this._pickPipelines.clear();
  this._snapPipelines.clear();
  this._pickHoverPipelines.clear();
  this._pickMetadataPipelines.clear();
  this._pickPrecisePass1Pipelines.clear();
  this._pickPrecisePass2Pipelines.clear();
  return true;
}

export function updateModelSplit(
  this: ModelPipelineVariantHost,
  active: boolean,
): boolean {
  const enabled = active === true;
  if (this._splitEnabled === enabled) {
    return false;
  }
  this._splitEnabled = enabled;
  clearAllOnScreenModelPipelines.call(this, true);
  return true;
}

export function updateModelColorFlag(
  this: ModelPipelineVariantHost,
  active: boolean,
): boolean {
  const enabled = active === true;
  if (this._modelColorEnabled === enabled) {
    return false;
  }
  this._modelColorEnabled = enabled;
  clearAllOnScreenModelPipelines.call(this, true);
  return true;
}

export function updateModelSilhouette(
  this: ModelPipelineVariantHost,
  active: boolean,
): boolean {
  const enabled = active === true;
  if (this._silhouetteEnabled === enabled) {
    return false;
  }
  this._silhouetteEnabled = enabled;
  clearAllOnScreenModelPipelines.call(this, true);
  return true;
}

export function updateModelWaterSceneVolume(
  this: ModelPipelineVariantHost,
  active: boolean,
): boolean {
  const enabled = active === true;
  if (Boolean(this._waterSceneVolumeEnabled) === enabled) {
    return false;
  }
  this._waterSceneVolumeEnabled = enabled;
  this._lifecycleEpoch = (this._lifecycleEpoch ?? 0) + 1;
  this._pipelines?.clear();
  this._pendingColorPipelines?.clear();
  this._depthWritePipelines?.clear();
  this._velocityPipelines?.clear();
  this._classificationPipelines?.clear();
  this._silhouetteModelPipelines?.clear();
  this._silhouetteColorPipelines?.clear();
  this._capturePipelines?.clear();
  if (this._device && typeof this._getOrCreateShaderModule === "function") {
    this._shaderModule_basic = null;
    this._shaderModule = null;
  }
  return true;
}

export function updateModelDiscardGuards(
  this: ModelPipelineVariantHost,
  allowClipping: boolean,
  allowBatchDiscard: boolean,
): boolean {
  const nextClip = allowClipping === true;
  const nextBatch = allowBatchDiscard === true;
  if (
    Boolean(this._allowClipping) === nextClip &&
    Boolean(this._allowBatchDiscard) === nextBatch
  ) {
    return false;
  }
  this._allowClipping = nextClip;
  this._allowBatchDiscard = nextBatch;
  if (!this._pipelines || !this._pendingColorPipelines) {
    return false;
  }
  if (
    this._pipelines.size === 0 &&
    this._pendingColorPipelines.size === 0 &&
    this._pickPipelines.size === 0 &&
    this._snapPipelines.size === 0 &&
    this._depthWritePipelines.size === 0 &&
    this._velocityPipelines.size === 0
  ) {
    return false;
  }
  this._lifecycleEpoch++;
  this._pipelines.clear();
  this._pendingColorPipelines.clear();
  this._pickPipelines.clear();
  this._snapPipelines.clear();
  this._depthWritePipelines.clear();
  this._velocityPipelines.clear();
  return true;
}

export function updateModelSceneFormat(
  this: ModelPipelineVariantHost,
  context: SceneFormatContext,
): void {
  const generation = context._scenePipelineFormatGeneration ?? 0;
  if (this._sceneFormatGeneration === generation) {
    return;
  }
  this._sceneFormatGeneration = generation;
  const newFormat = context.scenePipelineFormat ?? this._presentationFormat;
  if (newFormat !== this._presentationFormat) {
    this._presentationFormat = newFormat;
  }
  this._pickFormat = context.pickPipelineFormat ?? clampToPickFormat(newFormat);
  if (context.depthFormat) {
    this._depthFormat = context.depthFormat;
  }
  this._sampleCount = context._msaaSamples ?? 1;
  clearAllOnScreenModelPipelines.call(this, false);
}

const _sharedDerivedModelPipelines = new WeakMap<
  GPUShaderModule,
  WeakMap<GPUPipelineLayout, Map<string, GPURenderPipeline>>
>();

/**
 * Shares derived Model `GPURenderPipeline` instances across all `Model`s on a
 * device that produce the same `(shaderModule, pipelineLayout, stateKey)`.
 */
export function getOrCreateSharedModelDerivedPipeline(
  shaderModule: GPUShaderModule,
  pipelineLayout: GPUPipelineLayout,
  stateKey: string,
  build: () => GPURenderPipeline,
): { pipeline: GPURenderPipeline; hit: boolean } {
  let byLayout = _sharedDerivedModelPipelines.get(shaderModule);
  if (!byLayout) {
    byLayout = new WeakMap();
    _sharedDerivedModelPipelines.set(shaderModule, byLayout);
  }
  let byState = byLayout.get(pipelineLayout);
  if (!byState) {
    byState = new Map();
    byLayout.set(pipelineLayout, byState);
  }
  const existing = byState.get(stateKey);
  if (existing) {
    return { pipeline: existing, hit: true };
  }
  const pipeline = build();
  byState.set(stateKey, pipeline);
  return { pipeline, hit: false };
}

function invalidateSharedModelDerivedPipeline(
  shaderModule: GPUShaderModule,
  pipelineLayout: GPUPipelineLayout,
  stateKey: string,
): void {
  _sharedDerivedModelPipelines
    .get(shaderModule)
    ?.get(pipelineLayout)
    ?.delete(stateKey);
}

export function getDepthWriteModelPipeline(
  this: ModelPipelineVariantHost,
  alphaMode: number,
  doubleSided: boolean,
  materialDefines: number,
  frontFace?: GPUFrontFace,
): GPURenderPipeline {
  const md = this._normalizeMaterialDefines(materialDefines);
  const topology = this._primitiveTopology;
  const baseKey = this._metadataVariantKey(
    topologyVariantKey(computeKey(alphaMode, doubleSided, md), topology),
    md,
  );
  const key = frontFace === "cw" ? `${baseKey}|ff:cw` : baseKey;
  let pipeline = this._depthWritePipelines.get(key);
  if (pipeline) {
    return pipeline;
  }
  const hasTexCoord1 = (md & ShaderDefine.MODEL_HAS_TEXCOORD_1) !== 0;
  const hasFeatureId0 = (md & ShaderDefine.MODEL_HAS_FEATURE_ID_0) !== 0;
  const metadataSlotMode = this._metadataSlotMode(md);
  const shaderModule = this._getOrCreateShaderModule(md);
  const pipelineLayout = this._getOrCreatePipelineLayout(md);
  const packNT = this._packNormalsTangents();
  const sharedKey = `depthWrite|${this._presentationFormat}|${this._depthFormat}|${this._sampleCount}|${this._allowClipping ? 1 : 0}|${this._allowBatchDiscard ? 1 : 0}|${packNT ? 1 : 0}|${key}`;
  const validationEpoch = this._lifecycleEpoch;
  const res = getOrCreateSharedModelDerivedPipeline(
    shaderModule,
    pipelineLayout,
    sharedKey,
    () => {
      this._device.pushErrorScope("validation");
      const built = createPipeline(
        this._device,
        shaderModule,
        pipelineLayout,
        this._presentationFormat,
        this._depthFormat,
        alphaMode,
        doubleSided,
        true,
        hasTexCoord1,
        hasFeatureId0,
        this._sampleCount,
        metadataSlotMode,
        topology,
        this._allowClipping,
        this._allowBatchDiscard,
        packNT,
        frontFace,
      );
      this._device.popErrorScope().then((error) => {
        if (error) {
          invalidateSharedModelDerivedPipeline(
            shaderModule,
            pipelineLayout,
            sharedKey,
          );
          if (this._lifecycleEpoch === validationEpoch) {
            console.error(
              `[CesiumJS:webgpu] Model PBR depth-write pipeline creation failed (${error.message}); substituting flat-magenta error pipeline`,
            );
            this._depthWritePipelines.set(
              key,
              this._getOrCreateErrorPipeline(md, topology),
            );
            this._errorSwapGeneration++;
          }
        }
      });
      return built;
    },
  );
  pipeline = res.pipeline;
  this._depthWritePipelines.set(key, pipeline);
  return pipeline;
}

export function getSilhouetteModelVariantPipeline(
  this: ModelPipelineVariantHost,
  alphaMode: number,
  doubleSided: boolean,
  materialDefines: number,
  invisible?: boolean,
  frontFace?: GPUFrontFace,
): GPURenderPipeline {
  const md = this._normalizeMaterialDefines(materialDefines);
  const topology = this._primitiveTopology;
  const baseKey = this._metadataVariantKey(
    topologyVariantKey(
      `${computeKey(alphaMode, doubleSided, md)}:${invisible === true ? 1 : 0}`,
      topology,
    ),
    md,
  );
  const key = frontFace === "cw" ? `${baseKey}|ff:cw` : baseKey;
  let pipeline = this._silhouetteModelPipelines.get(key);
  if (pipeline) {
    return pipeline;
  }
  const hasTexCoord1 = (md & ShaderDefine.MODEL_HAS_TEXCOORD_1) !== 0;
  const hasFeatureId0 = (md & ShaderDefine.MODEL_HAS_FEATURE_ID_0) !== 0;
  const metadataSlotMode = this._metadataSlotMode(md);
  const shaderModule = this._getOrCreateShaderModule(md);
  const pipelineLayout = this._getOrCreatePipelineLayout(md);
  const packNT = this._packNormalsTangents();
  const sharedKey = `silModel|${this._presentationFormat}|${this._depthFormat}|${this._sampleCount}|${packNT ? 1 : 0}|${key}`;
  const validationEpoch = this._lifecycleEpoch;
  pipeline = getOrCreateSharedModelDerivedPipeline(
    shaderModule,
    pipelineLayout,
    sharedKey,
    () => {
      this._device.pushErrorScope("validation");
      const built = createSilhouetteModelPipeline(
        this._device,
        shaderModule,
        pipelineLayout,
        this._presentationFormat,
        this._depthFormat,
        alphaMode,
        doubleSided,
        hasTexCoord1,
        hasFeatureId0,
        this._sampleCount,
        metadataSlotMode,
        invisible === true,
        topology,
        packNT,
        frontFace,
      );
      this._device.popErrorScope().then((error) => {
        if (error) {
          invalidateSharedModelDerivedPipeline(
            shaderModule,
            pipelineLayout,
            sharedKey,
          );
          if (this._lifecycleEpoch === validationEpoch) {
            console.error(
              `[CesiumJS:webgpu] Model silhouette-model pipeline creation failed (${error.message}); substituting flat-magenta error pipeline`,
            );
            this._silhouetteModelPipelines.set(
              key,
              this._getOrCreateErrorPipeline(md, topology),
            );
            this._errorSwapGeneration++;
          }
        }
      });
      return built;
    },
  ).pipeline;
  this._silhouetteModelPipelines.set(key, pipeline);
  return pipeline;
}

export function getSilhouetteColorVariantPipeline(
  this: ModelPipelineVariantHost,
  alphaMode: number,
  doubleSided: boolean,
  materialDefines: number,
  translucent?: boolean,
): GPURenderPipeline {
  const md = this._normalizeMaterialDefines(materialDefines);
  const topology = this._primitiveTopology;
  const key = this._metadataVariantKey(
    topologyVariantKey(
      `${computeKey(alphaMode, doubleSided, md)}:${translucent === true ? 1 : 0}`,
      topology,
    ),
    md,
  );
  let pipeline = this._silhouetteColorPipelines.get(key);
  if (pipeline) {
    return pipeline;
  }
  const hasTexCoord1 = (md & ShaderDefine.MODEL_HAS_TEXCOORD_1) !== 0;
  const hasFeatureId0 = (md & ShaderDefine.MODEL_HAS_FEATURE_ID_0) !== 0;
  const metadataSlotMode = this._metadataSlotMode(md);
  const shaderModule = this._getOrCreateShaderModule(md);
  const pipelineLayout = this._getOrCreatePipelineLayout(md);
  const packNT = this._packNormalsTangents();
  const sharedKey = `silColor|${this._presentationFormat}|${this._depthFormat}|${this._sampleCount}|${packNT ? 1 : 0}|${key}`;
  const validationEpoch = this._lifecycleEpoch;
  pipeline = getOrCreateSharedModelDerivedPipeline(
    shaderModule,
    pipelineLayout,
    sharedKey,
    () => {
      this._device.pushErrorScope("validation");
      const built = createSilhouetteColorPipeline(
        this._device,
        shaderModule,
        pipelineLayout,
        this._presentationFormat,
        this._depthFormat,
        alphaMode,
        hasTexCoord1,
        hasFeatureId0,
        this._sampleCount,
        metadataSlotMode,
        translucent === true,
        topology,
        packNT,
      );
      this._device.popErrorScope().then((error) => {
        if (error) {
          invalidateSharedModelDerivedPipeline(
            shaderModule,
            pipelineLayout,
            sharedKey,
          );
          if (this._lifecycleEpoch === validationEpoch) {
            console.error(
              `[CesiumJS:webgpu] Model silhouette-color pipeline creation failed (${error.message}); substituting flat-magenta error pipeline`,
            );
            this._silhouetteColorPipelines.set(
              key,
              this._getOrCreateErrorPipeline(md, topology),
            );
            this._errorSwapGeneration++;
          }
        }
      });
      return built;
    },
  ).pipeline;
  this._silhouetteColorPipelines.set(key, pipeline);
  return pipeline;
}

export function getPickVariantPipeline(
  this: ModelPipelineVariantHost,
  alphaMode: number,
  doubleSided: boolean,
  materialDefines: number,
  onWallTimeMs: (elapsedMs: number) => void,
  frontFace?: GPUFrontFace,
): GPURenderPipeline {
  const md = this._normalizeMaterialDefines(materialDefines);
  const topology = this._primitiveTopology;
  const baseKey = this._metadataVariantKey(
    topologyVariantKey(computeKey(alphaMode, doubleSided, md), topology),
    md,
  );
  const key = frontFace === "cw" ? `${baseKey}|ff:cw` : baseKey;
  let pipeline = this._pickPipelines.get(key);
  if (pipeline) {
    return pipeline;
  }
  const shaderModule = this._getOrCreateShaderModule(
    md,
    this._pickLogDepthEnabled,
  );
  const pipelineLayout = this._getOrCreatePipelineLayout(md);
  const packNT = this._packNormalsTangents();
  const sharedKey = `pick|${this._pickFormat}|${this._depthFormat}|${this._pickLogDepthEnabled ? 1 : 0}|${this._allowClipping ? 1 : 0}|${this._allowBatchDiscard ? 1 : 0}|${packNT ? 1 : 0}|${key}`;
  pipeline = getOrCreateSharedModelDerivedPipeline(
    shaderModule,
    pipelineLayout,
    sharedKey,
    () =>
      createPickPipeline(
        this._device,
        shaderModule,
        pipelineLayout,
        this._pickFormat,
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
        onWallTimeMs,
        packNT,
        frontFace,
      ),
  ).pipeline;
  this._pickPipelines.set(key, pipeline);
  return pipeline;
}

export function getPickMetadataVariantPipeline(
  this: ModelPipelineVariantHost,
  alphaMode: number,
  doubleSided: boolean,
  materialDefines: number,
  frontFace?: GPUFrontFace,
): GPURenderPipeline {
  const md = this._normalizeMaterialDefines(materialDefines);
  const topology = this._primitiveTopology;
  const baseKey = this._metadataVariantKey(
    topologyVariantKey(
      `${computeKey(alphaMode, doubleSided, md)}_${
        this._metadataPickClassHash >>> 0
      }`,
      topology,
    ),
    md,
  );
  const key = frontFace === "cw" ? `${baseKey}|ff:cw` : baseKey;
  let pipeline = this._pickMetadataPipelines.get(key);
  if (pipeline) {
    return pipeline;
  }
  const pickModule = this._getOrCreateShaderModule(
    (md | ShaderDefine.METADATA_PICKING_ENABLED) >>> 0,
    this._pickLogDepthEnabled,
  );
  const pipelineLayout = this._getOrCreatePipelineLayout(md);
  const packNT = this._packNormalsTangents();
  const sharedKey = `pickMeta|${this._pickFormat}|${this._depthFormat}|${this._pickLogDepthEnabled ? 1 : 0}|${this._allowClipping ? 1 : 0}|${this._allowBatchDiscard ? 1 : 0}|${packNT ? 1 : 0}|${key}`;
  pipeline = getOrCreateSharedModelDerivedPipeline(
    pickModule,
    pipelineLayout,
    sharedKey,
    () =>
      createPickMetadataPipeline(
        this._device,
        pickModule,
        pipelineLayout,
        this._pickFormat,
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
  this._pickMetadataPipelines.set(key, pipeline);
  return pipeline;
}

export function getPickHoverVariantPipeline(
  this: ModelPipelineVariantHost,
  alphaMode: number,
  doubleSided: boolean,
  materialDefines: number,
  frontFace?: GPUFrontFace,
): GPURenderPipeline {
  if (alphaMode !== ALPHA_BLEND) {
    return this.getPickPipeline(
      alphaMode,
      doubleSided,
      materialDefines,
      frontFace,
    );
  }
  const md = this._normalizeMaterialDefines(materialDefines);
  const topology = this._primitiveTopology;
  const baseKey = this._metadataVariantKey(
    topologyVariantKey(computeKey(alphaMode, doubleSided, md), topology),
    md,
  );
  const key = frontFace === "cw" ? `${baseKey}|ff:cw` : baseKey;
  let pipeline = this._pickHoverPipelines.get(key);
  if (pipeline) {
    return pipeline;
  }
  const shaderModule = this._getOrCreateShaderModule(
    md,
    this._pickLogDepthEnabled,
  );
  const pipelineLayout = this._getOrCreatePipelineLayout(md);
  const packNT = this._packNormalsTangents();
  const sharedKey = `pickHover|${this._pickFormat}|${this._depthFormat}|${this._pickLogDepthEnabled ? 1 : 0}|${packNT ? 1 : 0}|${key}`;
  pipeline = getOrCreateSharedModelDerivedPipeline(
    shaderModule,
    pipelineLayout,
    sharedKey,
    () =>
      createPickHoverPipeline(
        this._device,
        shaderModule,
        pipelineLayout,
        this._pickFormat,
        this._depthFormat,
        doubleSided,
        (md & ShaderDefine.MODEL_HAS_TEXCOORD_1) !== 0,
        (md & ShaderDefine.MODEL_HAS_FEATURE_ID_0) !== 0,
        this._metadataSlotMode(md),
        topology,
        this._pickLogDepthEnabled,
        packNT,
        frontFace,
      ),
  ).pipeline;
  this._pickHoverPipelines.set(key, pipeline);
  return pipeline;
}

export function getPickPrecisePass1VariantPipeline(
  this: ModelPipelineVariantHost,
  alphaMode: number,
  doubleSided: boolean,
  materialDefines: number,
  frontFace?: GPUFrontFace,
): GPURenderPipeline {
  if (alphaMode !== ALPHA_BLEND) {
    return this.getPickPipeline(
      alphaMode,
      doubleSided,
      materialDefines,
      frontFace,
    );
  }
  const md = this._normalizeMaterialDefines(materialDefines);
  const topology = this._primitiveTopology;
  const baseKey = this._metadataVariantKey(
    topologyVariantKey(computeKey(alphaMode, doubleSided, md), topology),
    md,
  );
  const key = frontFace === "cw" ? `${baseKey}|ff:cw` : baseKey;
  let pipeline = this._pickPrecisePass1Pipelines.get(key);
  if (pipeline) {
    return pipeline;
  }
  const shaderModule = this._getOrCreateShaderModule(
    md,
    this._pickLogDepthEnabled,
  );
  const pipelineLayout = this._getOrCreatePipelineLayout(md);
  const packNT = this._packNormalsTangents();
  const sharedKey = `pickPrecise1|${this._pickFormat}|${this._depthFormat}|${this._pickLogDepthEnabled ? 1 : 0}|${packNT ? 1 : 0}|${key}`;
  pipeline = getOrCreateSharedModelDerivedPipeline(
    shaderModule,
    pipelineLayout,
    sharedKey,
    () =>
      createPickPrecisePass1Pipeline(
        this._device,
        shaderModule,
        pipelineLayout,
        this._pickFormat,
        this._depthFormat,
        doubleSided,
        (md & ShaderDefine.MODEL_HAS_TEXCOORD_1) !== 0,
        (md & ShaderDefine.MODEL_HAS_FEATURE_ID_0) !== 0,
        this._metadataSlotMode(md),
        topology,
        this._pickLogDepthEnabled,
        packNT,
        frontFace,
      ),
  ).pipeline;
  this._pickPrecisePass1Pipelines.set(key, pipeline);
  return pipeline;
}

export function getPickPrecisePass2VariantPipeline(
  this: ModelPipelineVariantHost,
  alphaMode: number,
  doubleSided: boolean,
  materialDefines: number,
  frontFace?: GPUFrontFace,
): GPURenderPipeline | null {
  if (alphaMode !== ALPHA_BLEND) {
    return null;
  }
  const md = this._normalizeMaterialDefines(materialDefines);
  const topology = this._primitiveTopology;
  const baseKey = this._metadataVariantKey(
    topologyVariantKey(computeKey(alphaMode, doubleSided, md), topology),
    md,
  );
  const key = frontFace === "cw" ? `${baseKey}|ff:cw` : baseKey;
  let pipeline = this._pickPrecisePass2Pipelines.get(key);
  if (pipeline) {
    return pipeline;
  }
  const shaderModule = this._getOrCreateShaderModule(
    md,
    this._pickLogDepthEnabled,
  );
  const pipelineLayout = this._getOrCreatePipelineLayout(md);
  const packNT = this._packNormalsTangents();
  const sharedKey = `pickPrecise2|${this._pickFormat}|${this._depthFormat}|${this._pickLogDepthEnabled ? 1 : 0}|${packNT ? 1 : 0}|${key}`;
  pipeline = getOrCreateSharedModelDerivedPipeline(
    shaderModule,
    pipelineLayout,
    sharedKey,
    () =>
      createPickPrecisePass2Pipeline(
        this._device,
        shaderModule,
        pipelineLayout,
        this._pickFormat,
        this._depthFormat,
        doubleSided,
        (md & ShaderDefine.MODEL_HAS_TEXCOORD_1) !== 0,
        (md & ShaderDefine.MODEL_HAS_FEATURE_ID_0) !== 0,
        this._metadataSlotMode(md),
        topology,
        this._pickLogDepthEnabled,
        packNT,
        frontFace,
      ),
  ).pipeline;
  this._pickPrecisePass2Pipelines.set(key, pipeline);
  return pipeline;
}

export function getVelocityVariantPipeline(
  this: ModelPipelineVariantHost,
  alphaMode: number,
  doubleSided: boolean,
  materialDefines: number,
  frontFace?: GPUFrontFace,
): GPURenderPipeline {
  const md = this._normalizeMaterialDefines(materialDefines);
  const topology = this._primitiveTopology;
  const baseKey = this._metadataVariantKey(
    topologyVariantKey(computeKey(alphaMode, doubleSided, md), topology),
    md,
  );
  const key = frontFace === "cw" ? `${baseKey}|ff:cw` : baseKey;
  let pipeline = this._velocityPipelines.get(key);
  if (pipeline) {
    return pipeline;
  }
  const shaderModule = this._getOrCreateShaderModule(
    md,
    undefined,
    ShaderDefineExt2.MODEL_HAS_VELOCITY,
  );
  const pipelineLayout = this._getOrCreatePipelineLayout(md);
  const packNT = this._packNormalsTangents();
  const sharedKey = `velocity|${this._depthFormat}|${this._sampleCount}|${this._allowClipping ? 1 : 0}|${this._allowBatchDiscard ? 1 : 0}|${packNT ? 1 : 0}|${key}`;
  pipeline = getOrCreateSharedModelDerivedPipeline(
    shaderModule,
    pipelineLayout,
    sharedKey,
    () =>
      createVelocityPipeline(
        this._device,
        shaderModule,
        pipelineLayout,
        this._depthFormat,
        alphaMode,
        doubleSided,
        (md & ShaderDefine.MODEL_HAS_TEXCOORD_1) !== 0,
        (md & ShaderDefine.MODEL_HAS_FEATURE_ID_0) !== 0,
        this._sampleCount,
        this._metadataSlotMode(md),
        topology,
        this._allowClipping,
        this._allowBatchDiscard,
        packNT,
        frontFace,
      ),
  ).pipeline;
  this._velocityPipelines.set(key, pipeline);
  return pipeline;
}

export function getClassificationVariantPipeline(
  this: ModelPipelineVariantHost,
  alphaMode: number,
  doubleSided: boolean,
  materialDefines: number,
  frontFace?: GPUFrontFace,
): GPURenderPipeline {
  const md = this._normalizeMaterialDefines(materialDefines);
  const topology = this._primitiveTopology;
  const baseKey = this._metadataVariantKey(
    topologyVariantKey(computeKey(alphaMode, doubleSided, md), topology),
    md,
  );
  const key = frontFace === "cw" ? `${baseKey}|ff:cw` : baseKey;
  let pipeline = this._classificationPipelines.get(key);
  if (pipeline) {
    return pipeline;
  }
  const shaderModule = this._getOrCreateShaderModule(md);
  const pipelineLayout = this._getOrCreatePipelineLayout(md);
  const packNT = this._packNormalsTangents();
  const sharedKey = `classification|${this._presentationFormat}|${this._depthFormat}|${this._sampleCount}|${packNT ? 1 : 0}|${key}`;
  pipeline = getOrCreateSharedModelDerivedPipeline(
    shaderModule,
    pipelineLayout,
    sharedKey,
    () =>
      createClassificationPipeline(
        this._device,
        shaderModule,
        pipelineLayout,
        this._presentationFormat,
        this._depthFormat,
        alphaMode,
        doubleSided,
        (md & ShaderDefine.MODEL_HAS_TEXCOORD_1) !== 0,
        (md & ShaderDefine.MODEL_HAS_FEATURE_ID_0) !== 0,
        this._sampleCount,
        this._metadataSlotMode(md),
        topology,
        packNT,
        frontFace,
      ),
  ).pipeline;
  this._classificationPipelines.set(key, pipeline);
  return pipeline;
}

export function getCaptureVariantPipeline(
  this: ModelPipelineVariantHost,
  alphaMode: number,
  doubleSided: boolean,
  materialDefines: number,
  faceFormat: GPUTextureFormat,
): GPURenderPipeline {
  const md = this._normalizeMaterialDefines(materialDefines);
  const topology = this._primitiveTopology;
  const key = this._metadataVariantKey(
    topologyVariantKey(
      `${computeKey(alphaMode, doubleSided, md)}_${faceFormat}_${
        this._logDepthEnabled ? 1 : 0
      }`,
      topology,
    ),
    md,
  );
  let pipeline = this._capturePipelines.get(key);
  if (pipeline) {
    return pipeline;
  }
  const captureModule = this._getOrCreateShaderModule(
    (md | ShaderDefine.CAPTURE_MODE) >>> 0,
  );
  const pipelineLayout = this._getOrCreatePipelineLayout(md);
  const packNT = this._packNormalsTangents();
  const sharedKey = `capture|${faceFormat}|${packNT ? 1 : 0}|${key}`;
  pipeline = getOrCreateSharedModelDerivedPipeline(
    captureModule,
    pipelineLayout,
    sharedKey,
    () =>
      createCapturePipeline(
        this._device,
        captureModule,
        pipelineLayout,
        faceFormat,
        doubleSided,
        (md & ShaderDefine.MODEL_HAS_TEXCOORD_1) !== 0,
        (md & ShaderDefine.MODEL_HAS_FEATURE_ID_0) !== 0,
        this._metadataSlotMode(md),
        topology,
        packNT,
      ),
  ).pipeline;
  this._capturePipelines.set(key, pipeline);
  return pipeline;
}
