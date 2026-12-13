/// <reference types="@webgpu/types" />
import ClusteredLightingChunk from "../../Shaders/WebGPU/chunks/structs/ClusteredLighting.js";
import ErrorPipelineWGSL from "../../Shaders/WebGPU/Model/ErrorPipeline.js";
import ModelPBRCompleteWGSL from "../../Shaders/WebGPU/Model/ModelPBRComplete.js";
import ModelSilhouetteStageWGSL from "../../Shaders/WebGPU/Model/ModelSilhouetteStage.js";
import { substituteClusteredLightingGroup } from "./WebGPUClusteredLightingBGL.js";
import { resolveSceneDepthStencil } from "./WebGPUDepthConfig.js";
import type { WebGPUPipelineConfig } from "./WebGPUDrawCommand.js";
import type { WebGPUModelDeviceResources } from "./WebGPUModelDeviceResources.js";
import { topologyVariantKey } from "./WebGPUModelMaterialBGLAndSamplers.js";
import {
  MODEL_TOPOLOGY_TRIANGLE_LIST,
  modelPrimitiveState,
  type ModelTopologyRealization,
} from "./WebGPUModelTopology.js";
import { buildColorPipelineDescriptor } from "./WebGPUModelVertexAndColorBuilders.js";
import { makeSceneFBTargets } from "./WebGPUSceneFBTargetHelpers.js";
import {
  ShaderDefine,
  ShaderDefineExt,
  ShaderSourceId,
} from "./WebGPUShaderDefines.js";
import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";
import { preprocess as preprocessShaderSource } from "./WebGPUShaderPreprocessor.js";

const _modelShaderModuleCaches = new WeakMap<
  GPUDevice,
  WebGPUShaderModuleCache
>();

export function getModelShaderModuleCache(
  device: GPUDevice,
): WebGPUShaderModuleCache {
  let cache = _modelShaderModuleCaches.get(device);
  if (!cache) {
    cache = new WebGPUShaderModuleCache(device);
    _modelShaderModuleCaches.set(device, cache);
  }
  return cache;
}

export interface ModelShaderCompositionHost {
  _device: GPUDevice;
  _presentationFormat: GPUTextureFormat;
  _depthFormat: GPUTextureFormat;
  _sampleCount: number;
  _allowClipping: boolean;
  _allowBatchDiscard: boolean;
  _logDepthEnabled: boolean;
  _splitEnabled: boolean;
  _modelColorEnabled: boolean;
  _silhouetteEnabled: boolean;
  _waterSceneVolumeEnabled: boolean;
  _modelDefinesExt2?: number;
  _metadataMatTransport: boolean;
  _metadataWGSL: string;
  _metadataClassHash: number;
  _metadataPickWGSL: string;
  _metadataPickClassHash: number;
  _customShaderWGSL: string;
  _customShaderClassHash: number;
  _primitiveTopology: ModelTopologyRealization;
  _shaderModuleCache: Map<string | number, GPUShaderModule>;
  _errorShaderModule: GPUShaderModule | null;
  _errorPipelines: Map<string | number, GPURenderPipeline>;
  _normalizeMaterialDefines(materialDefines: number): number;
  _metadataSlotMode(md: number): number;
  _getOrCreatePipelineLayout(materialDefines: number): GPUPipelineLayout;
  _getOrCreateShaderModule(
    materialDefines: number,
    pickLogOverride?: boolean,
    definesExt2?: number,
  ): GPUShaderModule;
  _packNormalsTangents(): boolean;
}

export interface ComposedModelColorSource {
  fullSource: string;
  effectiveDefines: number;
  effectiveDefinesExt: number;
  effectiveDefinesExt2: number;
  moduleKey: string | number;
  keySalt: number;
  variantHex: string;
  metadataClassHash: number;
  customShaderClassHash: number;
}

export function composeModelColorShaderSource(
  host: ModelShaderCompositionHost,
  materialDefines: number,
  logDepthBit: number,
  pickLogOverride?: boolean,
  definesExt2: number = 0,
): ComposedModelColorSource {
  const key = host._normalizeMaterialDefines(materialDefines);
  const captureBit = (materialDefines & ShaderDefine.CAPTURE_MODE) >>> 0;
  const metadataPickBit =
    (materialDefines & ShaderDefine.METADATA_PICKING_ENABLED) >>> 0;
  const splitBit = host._splitEnabled ? ShaderDefine.MODEL_SPLIT_ENABLED : 0;
  const modelColorBit = host._modelColorEnabled
    ? ShaderDefine.MODEL_HAS_COLOR
    : 0;
  const silhouetteBit = host._silhouetteEnabled
    ? ShaderDefine.MODEL_SILHOUETTE
    : 0;
  const metadataMatBit =
    host._metadataMatTransport === true &&
    (key & ShaderDefine.MODEL_HAS_METADATA) !== 0
      ? ShaderDefine.MODEL_METADATA_MAT_TRANSPORT
      : 0;
  const logDepthActiveForModule = pickLogOverride ?? host._logDepthEnabled;
  const effectiveDefines =
    (key |
      captureBit |
      metadataPickBit |
      splitBit |
      modelColorBit |
      silhouetteBit |
      metadataMatBit |
      (logDepthActiveForModule ? logDepthBit : 0)) >>>
    0;

  const hasMetadata =
    (effectiveDefines &
      (ShaderDefine.MODEL_HAS_METADATA |
        ShaderDefine.MODEL_HAS_PROPERTY_TEXTURES |
        ShaderDefine.MODEL_HAS_PROPERTY_TABLES)) !==
    0;
  const isMetadataPick = metadataPickBit !== 0 && hasMetadata;
  const metadataClassHash = !hasMetadata
    ? 0
    : isMetadataPick
      ? host._metadataPickClassHash >>> 0
      : host._metadataClassHash >>> 0;

  const hasCustomShader =
    (effectiveDefines &
      (ShaderDefine.MODEL_HAS_WGSL_CUSTOM_SHADER |
        ShaderDefine.MODEL_HAS_WGSL_CUSTOM_VERTEX)) !==
    0;
  const customShaderClassHash = !hasCustomShader
    ? 0
    : host._customShaderClassHash >>> 0;
  const effectiveDefinesExt =
    host._waterSceneVolumeEnabled && pickLogOverride === undefined
      ? ShaderDefineExt.WATER_SCENE_VOLUME
      : 0;
  const effectiveDefinesExt2 =
    ((definesExt2 !== 0 ? definesExt2 : (host._modelDefinesExt2 ?? 0)) | 0) >>>
    0;
  const moduleKey =
    metadataClassHash === 0 &&
    customShaderClassHash === 0 &&
    effectiveDefinesExt === 0 &&
    effectiveDefinesExt2 === 0
      ? effectiveDefines
      : effectiveDefinesExt2 === 0
        ? `${effectiveDefines}#${metadataClassHash}#${customShaderClassHash}#${effectiveDefinesExt}`
        : `${effectiveDefines}#${metadataClassHash}#${customShaderClassHash}#${effectiveDefinesExt}#${effectiveDefinesExt2}`;
  const variantHex = `0x${effectiveDefines.toString(16)}`;
  const clChunk = substituteClusteredLightingGroup(ClusteredLightingChunk, 3);
  const metadataChunk = !hasMetadata
    ? ""
    : isMetadataPick
      ? (host._metadataPickWGSL ?? host._metadataWGSL ?? "")
      : (host._metadataWGSL ?? "");
  const customShaderChunk = !hasCustomShader
    ? ""
    : (host._customShaderWGSL ?? "");
  const silhouetteChunk =
    silhouetteBit !== 0 ? `${ModelSilhouetteStageWGSL}\n` : "";
  const fullSource = `${clChunk}\n${silhouetteChunk}${metadataChunk}${customShaderChunk}${ModelPBRCompleteWGSL}`;
  const keySalt =
    customShaderClassHash === 0
      ? metadataClassHash
      : (metadataClassHash ^ customShaderClassHash) >>> 0;
  return {
    fullSource,
    effectiveDefines,
    effectiveDefinesExt,
    effectiveDefinesExt2,
    moduleKey,
    keySalt,
    variantHex,
    metadataClassHash,
    customShaderClassHash,
  };
}

export function getOrCreateModelShaderModule(
  host: ModelShaderCompositionHost,
  materialDefines: number,
  logDepthBit: number,
  pickLogOverride?: boolean,
  definesExt2: number = 0,
): GPUShaderModule {
  //>>includeStart('debug', pragmas.debug);
  if (
    (globalThis as { CesiumWebGPUForcePipelineError?: boolean })
      .CesiumWebGPUForcePipelineError === true
  ) {
    return host._device.createShaderModule({
      label: "Model PBR FORCED-ERROR (deliberate probe path)",
      code: "garbage_token_not_valid_wgsl",
    });
  }
  //>>includeEnd('debug');
  const composed = composeModelColorShaderSource(
    host,
    materialDefines,
    logDepthBit,
    pickLogOverride,
    definesExt2,
  );
  let module = host._shaderModuleCache.get(composed.moduleKey);
  if (module) {
    return module;
  }
  module = getModelShaderModuleCache(host._device).getOrCreate(
    ShaderSourceId.MODEL_PBR_COMPLETE,
    composed.fullSource,
    composed.effectiveDefines,
    `Model PBR ShaderModule [defines=${composed.variantHex}${
      composed.metadataClassHash !== 0
        ? ` meta=0x${composed.metadataClassHash.toString(16)}`
        : ""
    }${
      composed.customShaderClassHash !== 0
        ? ` cs=0x${composed.customShaderClassHash.toString(16)}`
        : ""
    }${
      composed.effectiveDefinesExt !== 0
        ? ` ext=0x${composed.effectiveDefinesExt.toString(16)}`
        : ""
    }${
      composed.effectiveDefinesExt2 !== 0
        ? ` ext2=0x${composed.effectiveDefinesExt2.toString(16)}`
        : ""
    }]`,
    composed.keySalt,
    0,
    composed.effectiveDefinesExt,
    composed.effectiveDefinesExt2,
  );
  host._shaderModuleCache.set(composed.moduleKey, module);
  return module;
}

export function buildModelOITColorConfig(
  host: ModelShaderCompositionHost,
  alphaMode: number,
  doubleSided: boolean,
  materialDefines: number,
  logDepthBit: number,
  frontFace?: GPUFrontFace,
): { shaderCode: string; pipelineConfig: WebGPUPipelineConfig } | null {
  const md = host._normalizeMaterialDefines(materialDefines);
  const composed = composeModelColorShaderSource(
    host,
    materialDefines,
    logDepthBit,
  );
  if (!composed.fullSource) {
    return null;
  }
  const shaderCode = preprocessShaderSource(
    composed.fullSource,
    (composed.effectiveDefines & ~logDepthBit) >>> 0,
    0,
    composed.effectiveDefinesExt,
  );
  const hasTexCoord1 = (md & ShaderDefine.MODEL_HAS_TEXCOORD_1) !== 0;
  const hasFeatureId0 = (md & ShaderDefine.MODEL_HAS_FEATURE_ID_0) !== 0;
  const metadataSlotMode = host._metadataSlotMode(md);
  const raw = buildColorPipelineDescriptor(
    host._getOrCreateShaderModule(md),
    host._getOrCreatePipelineLayout(md),
    host._presentationFormat,
    host._depthFormat,
    alphaMode,
    doubleSided,
    false,
    hasTexCoord1,
    hasFeatureId0,
    host._sampleCount,
    metadataSlotMode,
    host._primitiveTopology,
    host._device,
    host._allowClipping,
    host._allowBatchDiscard,
    host._packNormalsTangents(),
    frontFace,
  );
  return {
    shaderCode,
    pipelineConfig: {
      label: `OIT Model [${composed.variantHex}]`,
      layout: raw.layout as GPUPipelineLayout,
      vertexBuffers: raw.vertex.buffers as GPUVertexBufferLayout[],
      vertexEntryPoint: "vertexMain",
      fragmentEntryPoint: "fragmentMain",
      primitive: raw.primitive as GPUPrimitiveState,
      depthStencil: raw.depthStencil as GPUDepthStencilState,
      multisample: undefined,
    },
  };
}

export function getOrCreateModelErrorPipeline(
  host: ModelShaderCompositionHost,
  md: number,
  topology: ModelTopologyRealization = MODEL_TOPOLOGY_TRIANGLE_LIST,
): GPURenderPipeline {
  const key = topologyVariantKey(md, topology);
  let ep = host._errorPipelines.get(key);
  if (ep) {
    return ep;
  }
  if (!host._errorShaderModule) {
    host._errorShaderModule = host._device.createShaderModule({
      label: "Model PBR error (magenta) shader",
      code: ErrorPipelineWGSL,
    });
  }
  ep = host._device.createRenderPipeline({
    label: "Model PBR ERROR (magenta fallback)",
    layout: host._getOrCreatePipelineLayout(md),
    vertex: {
      module: host._errorShaderModule,
      entryPoint: "vertexMain",
      buffers: [
        {
          arrayStride: 12,
          stepMode: "vertex",
          attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }],
        },
      ],
    },
    fragment: {
      module: host._errorShaderModule,
      entryPoint: "fragmentMain",
      targets: makeSceneFBTargets(host._presentationFormat, {
        emitsGBuffer: true,
      }),
    },
    primitive: modelPrimitiveState(topology, "none"),
    depthStencil: resolveSceneDepthStencil(host._device, {
      format: host._depthFormat,
      depthWriteEnabled: true,
      depthCompare: "less-equal",
    }),
    multisample:
      host._sampleCount > 1 ? { count: host._sampleCount } : undefined,
  });
  host._errorPipelines.set(key, ep);
  return ep;
}

export interface ModelPoolAliasTarget {
  _defaultWhiteTexture: GPUTexture;
  _defaultWhiteTextureView: GPUTextureView;
  _defaultNormalTexture: GPUTexture;
  _defaultNormalTextureView: GPUTextureView;
  _defaultBlackTexture: GPUTexture;
  _defaultBlackTextureView: GPUTextureView;
  _defaultSampler: GPUSampler;
  _defaultIBLCubemap: GPUTexture;
  _defaultIBLCubemapView: GPUTextureView;
  _defaultIBLSampler: GPUSampler;
  _defaultSHBuffer: GPUBuffer;
  _defaultBrdfLut: GPUTexture;
  _defaultBrdfLutView: GPUTextureView;
  _defaultBrdfLutSampler: GPUSampler;
  _defaultPropertyTexture: GPUTexture;
  _defaultPropertyTextureView: GPUTextureView;
  _propertyTextureSampler: GPUSampler;
  _samplerCache: Map<string, GPUSampler>;
  _defaultNormalBuffer: GPUBuffer;
  _defaultTangentBuffer: GPUBuffer;
  _defaultUVBuffer: GPUBuffer;
  _defaultColorBuffer: GPUBuffer;
  _defaultJointsBuffer: GPUBuffer;
  _defaultWeightsBuffer: GPUBuffer;
  _defaultFeatureIdBuffer: GPUBuffer;
  _defaultJointBuffer: GPUBuffer;
  _defaultMorphDeltaBuffer: GPUBuffer;
  _defaultMorphWeightBuffer: GPUBuffer;
  _defaultInstancingBuffer: GPUBuffer;
  _defaultVectorDataBuffer: GPUBuffer;
  _defaultOutlineBuffer: GPUBuffer;
  _defaultInstanceBG: GPUBindGroup;
  _defaultFeatureUniformBuffer: GPUBuffer;
  _defaultFeatureIdEntries: () => GPUBindGroupEntry[];
}

export function assignModelPoolDefaultAliases(
  target: ModelPoolAliasTarget,
  res: WebGPUModelDeviceResources,
): void {
  target._defaultWhiteTexture = res.defaultWhiteTexture;
  target._defaultWhiteTextureView = res.defaultWhiteTextureView;
  target._defaultNormalTexture = res.defaultNormalTexture;
  target._defaultNormalTextureView = res.defaultNormalTextureView;
  target._defaultBlackTexture = res.defaultBlackTexture;
  target._defaultBlackTextureView = res.defaultBlackTextureView;
  target._defaultSampler = res.defaultSampler;
  target._defaultIBLCubemap = res.defaultIBLCubemap;
  target._defaultIBLCubemapView = res.defaultIBLCubemapView;
  target._defaultIBLSampler = res.defaultIBLSampler;
  target._defaultSHBuffer = res.defaultSHBuffer;
  target._defaultBrdfLut = res.defaultBrdfLut;
  target._defaultBrdfLutView = res.defaultBrdfLutView;
  target._defaultBrdfLutSampler = res.defaultBrdfLutSampler;
  target._defaultPropertyTexture = res.defaultPropertyTexture;
  target._defaultPropertyTextureView = res.defaultPropertyTextureView;
  target._propertyTextureSampler = res.propertyTextureSampler;
  target._samplerCache = res.samplerCache;

  target._defaultNormalBuffer = res.defaultNormalBuffer;
  target._defaultTangentBuffer = res.defaultTangentBuffer;
  target._defaultUVBuffer = res.defaultUVBuffer;
  target._defaultColorBuffer = res.defaultColorBuffer;
  target._defaultJointsBuffer = res.defaultJointsBuffer;
  target._defaultWeightsBuffer = res.defaultWeightsBuffer;
  target._defaultFeatureIdBuffer = res.defaultFeatureIdBuffer;
  target._defaultJointBuffer = res.defaultJointBuffer;
  target._defaultMorphDeltaBuffer = res.defaultMorphDeltaBuffer;
  target._defaultMorphWeightBuffer = res.defaultMorphWeightBuffer;
  target._defaultInstancingBuffer = res.defaultInstancingBuffer;
  target._defaultVectorDataBuffer = res.defaultVectorDataBuffer;
  target._defaultOutlineBuffer = res.defaultOutlineBuffer;
  target._defaultInstanceBG = res.defaultInstanceBG;
  target._defaultFeatureUniformBuffer = res.defaultFeatureUniformBuffer;
  target._defaultFeatureIdEntries = () => [
    { binding: 26, resource: target._defaultWhiteTextureView },
    { binding: 27, resource: target._defaultSampler },
    { binding: 28, resource: target._defaultWhiteTextureView },
    { binding: 29, resource: target._defaultSampler },
    {
      binding: 30,
      resource: { buffer: target._defaultFeatureUniformBuffer },
    },
    { binding: 31, resource: target._defaultWhiteTextureView },
    { binding: 32, resource: target._defaultSampler },
  ];
}
