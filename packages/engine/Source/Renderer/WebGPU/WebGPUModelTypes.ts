/// <reference types="@webgpu/types" />
import type { BoundingSphere, Cartesian3, Matrix4 } from "@cesium/core";
import type { StubTextureWrapper } from "./Stubs/WebGLStubTypes.js";
import type {
  ensurePropertyTextureResources,
  ensurePropertyTableResources,
} from "./WebGPUModelMetadata.js";
import type WebGPUBuffer from "./WebGPUBuffer.js";
import type WebGPUDrawCommand from "./WebGPUDrawCommand.js";
import type { WebGPUPipelineConfig } from "./WebGPUDrawCommand.js";
import type {
  EdgeEmitterCache,
  EdgePrimitiveResources,
} from "./WebGPUEdgeVisibilityEmitter.js";
import type { DrawCommandWithDerivedSlot } from "./WebGPUPickCommandHelpers.js";
import type {
  CancelMipFn,
  ClippingCollectionLike,
  CustomShaderResourcesLike,
  EnqueueMipFn,
  EnvironmentMapManagerLike,
  ImageBasedLightingLike,
  InstancingResourcesLike,
  PunctualLightLike,
} from "./WebGPUModelStageTypesAndConstants.js";

export * from "./WebGPUModelStageTypesAndConstants.js";

export const MERGED_MATERIAL_SLOT_PRIMARY = 0;
export const MERGED_MATERIAL_SLOT_SILHOUETTE = 1;
export const MERGED_MATERIAL_SLOT_TRANSLUCENT = 2;

// Constructor argument type for WebGPUDrawCommand (the options interface is not
// exported); command-arg literals carry renderer-attached extras this façade
// intentionally does not narrow.
export type WebGPUDrawArgs = ConstructorParameters<typeof WebGPUDrawCommand>[0];

// JS-interop typed façades.
// Type-only shapes over the untyped-JS extractor output (ModelMaterialInfo /
// extractPrimitiveGeometry / extractSkinData) and the per-model / per-primitive
// GPU-resource caches this renderer owns. They carry no runtime code, so the
// emitted JavaScript is unaffected by them.

export type TypedArray =
  | Float32Array
  | Float64Array
  | Uint32Array
  | Uint16Array
  | Uint8Array
  | Int32Array
  | Int16Array
  | Int8Array;
export type NumArray = TypedArray | number[];
export type Vec = number[] | Float32Array;
export type GPUBufferOrNull = GPUBuffer | null;
export type GPUPipelineOrNull = GPURenderPipeline | null;
// Keep the renderer's JS-interop façades coupled to the metadata upload
// functions' actual contracts.  These aliases are derived rather than
// duplicated so a JSDoc refinement in WebGPUModelMetadata.js cannot silently
// turn the local layout fields back into `unknown` at the call sites.
export type PropertyTextureLayout = Parameters<
  typeof ensurePropertyTextureResources
>[2];
export type PropertyTableLayout = Parameters<
  typeof ensurePropertyTableResources
>[2];

import type { ColorLike } from "./WebGPUSharedTypes.js";

export type { ColorLike };

export interface ImageSourceLike {
  width?: number;
  naturalWidth?: number;
  height?: number;
  naturalHeight?: number;
}

export interface SamplerLike {
  // Cesium `Sampler` uses `minificationFilter`; a raw glTF sampler uses
  // `minFilter`. Read both (mirrors `getSamplerForReader`).
  minificationFilter?: number;
  minFilter?: number;
}
export interface TextureReaderLike {
  texture?: {
    _texture?: StubTextureWrapper | null;
    _source?: ImageSourceLike | null;
    source?: ImageSourceLike | null;
    _image?: ImageSourceLike | null;
    _sampler?: SamplerLike | null;
    sampler?: SamplerLike | null;
  } | null;
  sampler?: SamplerLike | null;
  texCoord?: number;
  transform?: ArrayLike<number> | null;
}
export type ReaderOrNull = TextureReaderLike | null | undefined;

export interface MaterialInfo {
  materialFlags: number;
  alphaMode: number;
  alphaCutoff: number;
  isDoubleSided: boolean;
  baseColorFactor: Vec;
  metallicFactor: number;
  roughnessFactor: number;
  normalScale: number;
  occlusionStrength: number;
  emissiveFactor: Vec;
  diffuseFactor: Vec;
  specularFactor: Vec;
  glossinessFactor: number;
  hasClearcoat: boolean;
  clearcoatFactor: number;
  clearcoatRoughnessFactor: number;
  clearcoatNormalScale: number;
  hasSpecularExt: boolean;
  specularExtFactor: number;
  specularExtColorFactor: Vec;
  hasAnisotropy: boolean;
  anisotropyStrength: number;
  anisotropyRotation: number;
  hasIridescence: boolean;
  iridescenceFactor: number;
  iridescenceIor: number;
  iridescenceThicknessMinimum: number;
  iridescenceThicknessMaximum: number;
  hasSheen: boolean;
  sheenColorFactor: Vec;
  sheenRoughnessFactor: number;
  hasVolume: boolean;
  thicknessFactor: number;
  attenuationDistance: number;
  attenuationColor: Vec;
  hasTransmission: boolean;
  transmissionFactor: number;
  baseColorTextureReader?: ReaderOrNull;
  diffuseTextureReader?: ReaderOrNull;
  normalTextureReader?: ReaderOrNull;
  metallicRoughnessTextureReader?: ReaderOrNull;
  specGlossTextureReader?: ReaderOrNull;
  emissiveTextureReader?: ReaderOrNull;
  occlusionTextureReader?: ReaderOrNull;
  clearcoatTextureReader?: ReaderOrNull;
  clearcoatRoughnessTextureReader?: ReaderOrNull;
  clearcoatNormalTextureReader?: ReaderOrNull;
  specularExtTextureReader?: ReaderOrNull;
  specularExtColorTextureReader?: ReaderOrNull;
  anisotropyTextureReader?: ReaderOrNull;
  iridescenceTextureReader?: ReaderOrNull;
  iridescenceThicknessTextureReader?: ReaderOrNull;
  sheenColorTextureReader?: ReaderOrNull;
  sheenRoughnessTextureReader?: ReaderOrNull;
  transmissionTextureReader?: ReaderOrNull;
  thicknessTextureReader?: ReaderOrNull;
}

export interface PrimitiveGeometry {
  vertexCount: number;
  indexCount: number;
  indexType: string | number;
  indexData?: Uint16Array | Uint32Array | null;
  // Byte width of the original glTF index accessor (1 / 2 / 4). Only `1`
  // changes behavior: it tells the topology realization that `0x00FF` entries
  // in `indexData` were `0xFF` primitive-restart sentinels before the
  // extractor's mandatory uint8 → uint16 upcast.
  indexSourceComponentBytes?: number;
  primitiveType: number;
  morphTargetCount: number;
  morphTargets?: ReadonlyArray<{
    positionData?: Float32Array | null;
    normalData?: Float32Array | null;
    tangentData?: Float32Array | null;
  }> | null;
  positionData?: Float32Array | null;
  normalData?: Float32Array | null;
  tangentData?: Float32Array | null;
  texCoord0Data?: Float32Array | null;
  texCoord1Data?: Float32Array | null;
  color0Data?: TypedArray | null;
  color0ComponentType?: string;
  color0ComponentCount?: number;
  color0Normalized?: boolean;
  joints0Data?: TypedArray | null;
  weights0Data?: Float32Array | null;
  featureId0Data?: Float32Array | null;
  featureId0SetIndex: number;
  featureId0Synthesized: boolean;
  outlineCoordinates?: Float32Array | null;
  metadataData?: TypedArray | null;
  metadataClassHash?: number;
  metadataWGSL?: string | null;
  metadataMatTransport?: boolean;
  wgslStyleSchemaKey?: string | null;
  propertyTableLayout?: PropertyTableLayout;
  propertyTextureLayout?: PropertyTextureLayout;
  hasNormals: boolean;
  hasTangents: boolean;
  hasTexCoord0: boolean;
  hasTexCoord1: boolean;
  hasColor0: boolean;
  hasJoints: boolean;
  hasFeatureId0: boolean;
  hasMetadata: boolean;
  hasPropertyTables: boolean;
  hasPropertyTextures: boolean;
}

export interface PrimitiveGeometryViewRecord {
  base: PrimitiveGeometry;
  view: PrimitiveGeometry;
  implicitFeatureIdSource?: object | null;
  implicitFeatureIdOffset?: number;
  implicitFeatureIdRepeat?: number;
  implicitFeatureIdVertexCount?: number;
  implicitFeatureIdData?: Float32Array | null;
}

export interface ModelMetadataDescriptor {
  metadataData?: Float32Array;
  propertyTextureLayout?: PropertyTextureLayout;
  propertyTableLayout?: PropertyTableLayout;
  metadataWGSL?: string;
  metadataClassHash: number;
  metadataMatTransport: boolean;
  wgslStyleSchemaKey?: string;
  hasMetadata: boolean;
  hasPropertyTextures: boolean;
  hasPropertyTables: boolean;
}

export interface PrimitiveRenderData {
  positionBuffer: GPUBufferOrNull;
  positionBuffer2D?: GPUBufferOrNull;
  normalBuffer: GPUBufferOrNull;
  tangentBuffer: GPUBufferOrNull;
  uvBuffer: GPUBufferOrNull;
  uv1Buffer?: GPUBufferOrNull;
  colorBuffer: GPUBufferOrNull;
  jointsBuffer: GPUBufferOrNull;
  weightsBuffer: GPUBufferOrNull;
  featureIdBuffer: GPUBufferOrNull;
  indexBuffer: GPUBufferOrNull;
  _metadataBuffer: GPUBufferOrNull;
  materialBuffer?: WebGPUBuffer | null;
  materialBufferSilhouette?: WebGPUBuffer | null;
  materialBufferTranslucent?: WebGPUBuffer | null;
  materialData?: Float32Array | null;
  materialDataSilhouette?: Float32Array | null;
  materialDataTranslucent?: Float32Array | null;
  materialUploadState?: PackedMaterialUploadState | null;
  materialUploadStateSilhouette?: PackedMaterialUploadState | null;
  materialUploadStateTranslucent?: PackedMaterialUploadState | null;
  _metadataMatTransport: boolean;
  _propertyTextureResources: unknown;
  propertyTextureEntries: GPUBindGroupEntry[] | null;
  _propertyTableResources: unknown;
  propertyTableEntries: GPUBindGroupEntry[] | null;
  indexCount: number;
  indexFormat: GPUIndexFormat;
  vertexCount: number;
  topology: GPUPrimitiveTopology;
  // The strip index format is half the topology axis and travels with it
  // everywhere: pipeline descriptor, pipeline cache key, shadow cast key.
  // `undefined` for every non-strip topology.
  stripIndexFormat: GPUIndexFormat | undefined;
  materialBindGroup: GPUBindGroup | null;
  textureBindGroup: GPUBindGroup | null;
  pipeline: GPUPipelineOrNull;
  _cullStateKey?: string;
  depthWritePipeline?: GPUPipelineOrNull;
  pickPipeline?: GPUPipelineOrNull;
  // RGBA32F snap-payload pipeline, allocated only for scenes whose app has
  // called `Scene.snap`.
  snapPipeline?: GPUPipelineOrNull;
  pickHoverPipeline?: GPUPipelineOrNull;
  pickPrecisePass1Pipeline?: GPUPipelineOrNull;
  pickPrecisePass2Pipeline?: GPUPipelineOrNull;
  silhouettePipeline?: GPUPipelineOrNull;
  silhouetteColorPipeline?: GPUPipelineOrNull;
  translucentPipeline?: GPUPipelineOrNull;
  velocityPipeline?: GPUPipelineOrNull;
  gpuTextures: GPUTexture[];
  textureViews?: Record<string, GPUTextureView | null> | null;
  textureSamplers?: Record<string, GPUSampler | null> | null;
  // Resolves the sampler a texture reader's own sampler block asks for,
  // through the pipeline cache the primitive was built with.
  resolveTextureSampler?: ((reader: ReaderOrNull) => GPUSampler) | null;
  textureEntries?: GPUBindGroupEntry[] | null;
  placeholderSlots?: Set<string>;
  matInfo?: MaterialInfo;
  _materialBase?: MaterialInfo;
  _materialView?: MaterialInfo;
  _effectiveAlphaMode?: number;
  materialDefines?: number;
  hasSkinningAttributes: boolean;
  refractionViewBound?: GPUTextureView | null;
  edgeResources?: EdgePrimitiveResources | false | null;
  _customShaderWGSL?: string | null;
  _customShaderClassHash?: number;
  _metadataWGSL?: string | null;
  _metadataClassHash?: number;
  _wgslStyleSchemaKey?: string | null;
  _project2DRefKey?: string | number | null;
  _pipelineNeedsRefetch?: boolean;
  _stamp3DTileStencil?: boolean;
  _fetchedErrorGen?: number;
  _geometryBase?: PrimitiveGeometry;
  _geometryAnnotationMask?: number;
  _featureIdData?: Float32Array | null;
  _metadataDescriptor?: ModelMetadataDescriptor;
  _mergedInstanceBindGroupCache?: MergedInstanceBindGroupCache;
  // Merged group-1 (material) bind-group cache, one slot per material-buffer
  // variant so silhouette/translucent never alias the primary.
  _mergedMaterialBindGroupCache?: MergedMaterialBindGroupCache;
  _mergedMaterialBindGroupCacheSilhouette?: MergedMaterialBindGroupCache;
  _mergedMaterialBindGroupCacheTranslucent?: MergedMaterialBindGroupCache;
  // Stable owner for shadow bind groups. Model draw commands are rebuilt each
  // frame, so command-local caches would allocate again every frame.
  _shadowCastBindGroupCacheHost?: Record<string, unknown>;
  deformHandle?:
    | import("./WebGPUModelDeformDispatcher.js").ModelDeformPrimitiveHandle
    | null;
  deformDispatches?: number;
  outlineBuffer?: GPUBufferOrNull;
  _outlineSourceTypedArray?: Float32Array | null;
  _modelDefinesExt2?: number;
  _imageryEntries?: GPUBindGroupEntry[] | null;
  wireframeIndexBuffer?: GPUBufferOrNull;
  wireframeIndexCount?: number;
  wireframeIndexFormat?: GPUIndexFormat;
  wireframeSourceKey?: unknown;
  _wireframeActive?: boolean;
}

export interface MergedMaterialBindGroupCache {
  device: GPUDevice;
  layout: GPUBindGroupLayout;
  materialBuffer: WebGPUBuffer | null;
  textureEntries: GPUBindGroupEntry[] | null | undefined;
  featureIdEntries: GPUBindGroupEntry[] | null | undefined;
  iblEntries: GPUBindGroupEntry[] | null | undefined;
  imageryEntries?: GPUBindGroupEntry[] | null;
  bindGroup: GPUBindGroup;
}

export interface PackedMaterialUploadState {
  currentWords: Uint32Array;
  uploadedWords: Uint32Array;
  uploaded: boolean;
}

export interface ModelShadowCastUniformHost {
  shadowCastData?: Float32Array | null;
  shadowCastUB?: WebGPUBuffer | null;
  shadowCastUploadState?: PackedMaterialUploadState;
  shadowCastDevice?: GPUDevice;
}

export interface ModelCommandShadowFlags {
  readonly castShadows: boolean;
  readonly receiveShadows: boolean;
}

export interface MergedInstanceBindGroupCache {
  device: GPUDevice;
  layout: GPUBindGroupLayout;
  jointBuffer: GPUBuffer;
  morphDeltaBuffer: GPUBuffer;
  morphWeightBuffer: GPUBuffer;
  instanceBuffer: GPUBuffer;
  prevJointBuffer: GPUBuffer;
  prevMorphWeightBuffer: GPUBuffer;
  prevInstanceBuffer: GPUBuffer;
  clippingBuffer: GPUBuffer;
  vectorBuffer: GPUBuffer;
  outlineBuffer: GPUBuffer;
  bindGroup: GPUBindGroup;
}

export interface SkinData {
  jointCount?: number;
  packedJointMatrices?: Float32Array | null;
  byteLength?: number;
}

// Fields shared by the per-node cache and (for identity-transform models) the
// model-level cache when hosting the SCENE2D IDL-duplicate camera resources.
export interface Idl2DHost {
  // CPU staging only. The IDL duplicate's camera block rides the per-frame
  // arena exactly like the primary view's; only the pack target is retained
  // here so the y-shifted matrix does not re-allocate per frame.
  cameraData2DIdl?: Float32Array | null;
  idlModelMatrix2D?: Matrix4 | null;
  idlBoundingSphere2D?: BoundingSphere | null;
}

export interface NodeCache extends Idl2DHost, ModelShadowCastUniformHost {
  jointBuffer?: GPUBufferOrNull;
  prevJointBuffer?: GPUBufferOrNull;
  instancingBuffer?: GPUBufferOrNull;
  instanceCount?: number;
  instancingProvenance?: Record<string, unknown>;
  instancingProvenanceScratchPool?: Array<Record<string, unknown>>;
  instancingProvenanceScratchDepth?: number;
  instancingConvergenceDepth?: number;
  instancingConvergenceRemaining?: number;
  instancingResources?: InstancingResourcesLike;
  instancingPublicationEpoch?: number;
  instancingResourcesDestroyed?: boolean;
  retiredInstancingBuffers?: Set<GPUBuffer>;
  jointBufferSize?: number;
  packedJointMatrices?: Float32Array | null;
  prevPackedJointMatrices?: Float32Array | null;
  // CPU staging for this node's packed camera block. Retained because the
  // shadow-cast UB reads the model-space RTE eye back out of it; the GPU bytes
  // live in the per-frame arena, never in a per-node buffer.
  cameraData?: Float32Array | null;
  skinningBG?: GPUBindGroup | null;
  prevNodeModelMatrix?: Matrix4 | null;
}

export interface PipelineCacheLike {
  cameraBGL: GPUBindGroupLayout;
  instanceBGL: GPUBindGroupLayout;
  defaultInstanceBindGroup: GPUBindGroup;
  defaultSampler: GPUSampler;
  defaultWhiteTexture: GPUTexture;
  defaultBlackTexture: GPUTexture;
  defaultNormalTexture: GPUTexture;
  getDefaultTextureView(texture: GPUTexture): GPUTextureView;
  defaultPropertyTexture: GPUTexture;
  defaultBrdfLutView: GPUTextureView;
  defaultBrdfLutSampler: GPUSampler;
  defaultIBLCubemapView: GPUTextureView;
  defaultIBLSampler: GPUSampler;
  defaultSHBuffer: GPUBuffer;
  defaultColorBuffer: GPUBuffer;
  defaultNormalBuffer: GPUBuffer;
  defaultTangentBuffer: GPUBuffer;
  defaultUVBuffer: GPUBuffer;
  defaultJointBuffer: GPUBuffer;
  defaultJointsBuffer: GPUBuffer;
  defaultWeightsBuffer: GPUBuffer;
  defaultInstancingBuffer: GPUBuffer;
  defaultMorphDeltaBuffer: GPUBuffer;
  defaultMorphWeightBuffer: GPUBuffer;
  defaultVectorDataBuffer?: GPUBuffer;
  defaultOutlineBuffer?: GPUBuffer;
  defaultFeatureIdBuffer: GPUBuffer;
  defaultFeatureIdEntries(...args: unknown[]): GPUBindGroupEntry[];
  propertyTextureSampler: GPUSampler;
  propertyTextureEntries(...args: unknown[]): GPUBindGroupEntry[];
  propertyTableEntries(...args: unknown[]): GPUBindGroupEntry[];
  clearCustomShaderWGSL(...args: unknown[]): void;
  clearMetadataWGSL(...args: unknown[]): void;
  _errorSwapGeneration: number;
  _sceneFormatGeneration: number;
  _pendingColorPipelines: Map<string | number, Promise<GPURenderPipeline>>;
  // The on-screen color pipeline resolves asynchronously through the central
  // cache and returns null while the variant is still compiling.
  getPipeline(...args: unknown[]): GPURenderPipeline | null;
  // OIT accumulation variant inputs for a translucent model color/twin command
  // (non-LOG_DEPTH source plus shared-layout pipeline config).
  getOITColorConfig(
    alphaMode: number,
    doubleSided: boolean,
    materialDefines: number,
    frontFace?: GPUFrontFace,
  ): { shaderCode: string; pipelineConfig: WebGPUPipelineConfig } | null;
  getDepthWritePipeline(...args: unknown[]): GPURenderPipeline;
  getClassificationPipeline(...args: unknown[]): GPURenderPipeline;
  getCapturePipeline(...args: unknown[]): GPURenderPipeline;
  getPickPipeline(...args: unknown[]): GPURenderPipeline;
  // RGBA32F snap-payload pipeline.
  getSnapPipeline(...args: unknown[]): GPURenderPipeline;
  getPickHoverPipeline(...args: unknown[]): GPURenderPipeline;
  getPickMetadataPipeline(...args: unknown[]): GPURenderPipeline;
  getPickPrecisePass1Pipeline(...args: unknown[]): GPURenderPipeline;
  getPickPrecisePass2Pipeline(...args: unknown[]): GPURenderPipeline;
  getSilhouetteColorPipeline(...args: unknown[]): GPURenderPipeline;
  getSilhouetteModelPipeline(...args: unknown[]): GPURenderPipeline;
  getVelocityPipeline(...args: unknown[]): GPURenderPipeline;
  getOrCreateMaterialBGL(...args: unknown[]): GPUBindGroupLayout;
  getSamplerForReader(...args: unknown[]): GPUSampler;
  setPrimitiveTopology(...args: unknown[]): void;
  setModelDefinesExt2?(definesExt2: number): void;
  setCustomShaderWGSL(...args: unknown[]): void;
  setMetadataWGSL(...args: unknown[]): void;
  setMetadataPickWGSL(...args: unknown[]): void;
  maybeUpdateForLogDepth(...args: unknown[]): boolean;
  maybeUpdateForPickLogDepth(...args: unknown[]): boolean;
  maybeUpdateForModelColor(...args: unknown[]): boolean;
  maybeUpdateForSceneFormat(...args: unknown[]): boolean;
  maybeUpdateForSilhouette(...args: unknown[]): boolean;
  maybeUpdateForSplit(...args: unknown[]): boolean;
  maybeUpdateForWaterSceneVolume?(...args: unknown[]): boolean;
  maybeUpdateForDiscardGuards?(
    allowClipping: boolean,
    allowBatchDiscard: boolean,
  ): boolean;
  destroy(...args: unknown[]): void;
}

export interface ModelWebGPUCache
  extends Idl2DHost, ModelShadowCastUniformHost {
  // Exact native-resource ownership. A GPUDevice may be reused across a
  // context recovery, so both values participate in validity.
  device: GPUDevice;
  resourceGeneration: number;
  _deviceInvalidationUnsub?: (() => void) | null;
  _disposeInProgress?: boolean;
  _enqueueTextureMipGeneration?: EnqueueMipFn;
  // Cancels frame-owned mip work before a model-owned fallback texture is
  // destroyed during replacement, invalidation, or final teardown.
  _cancelTextureMipGeneration?: CancelMipFn;
  // Model-wide tile-feature picking resources. They are distinct from the
  // per-primitive `pickIds` record owned by WebGPUPickCommandHelpers.
  _featurePickIds?: Map<number, { destroy(): void }>;
  _featurePickGPUTexture?: GPUTexture | null;
  _featurePickBatchTexture?: unknown;
  _featurePickFeaturesLength?: number;
  _featurePickTextureWidth?: number;
  _featurePickTextureHeight?: number;
  _retiredFeaturePickGenerations?: Map<GPUTexture, Set<{ destroy(): void }>>;
  primitives: { [key: string]: PrimitiveRenderData };
  geometryViews?: { [key: string]: PrimitiveGeometryViewRecord };
  nodes: { [key: string]: NodeCache };
  pipelineCache: PipelineCacheLike;
  // CPU staging for the model-level (identity-transform) camera block. See
  // NodeCache.cameraData; the GPU bytes live in the arena.
  cameraData?: Float32Array | null;
  // CPU staging for the model-and-view-wide light block, packed at most once
  // per update. It is model-level because the block itself is: the same bytes
  // would otherwise be duplicated into one uniform buffer per primitive.
  lightData?: Float32Array | null;
  effectsBG?: GPUBindGroup | null;
  edgeEmitterCache?: EdgeEmitterCache | null;
  hasEdgeFeatureIds?: boolean;
  prevModelMatrix?: Matrix4 | null;
  // Set once `updateWebGPUModel` has walked the whole scene graph (i.e.
  // reached its tail rather than bailing at the missing-`_sceneGraph` guard).
  // Distinguishes "this model genuinely caches no primitives" from "the
  // primitive map is not populated yet" for the readiness check.
  _warmupTraversalComplete?: boolean;
  _project2DActive?: boolean;
  _project2DBoundingSphere?: BoundingSphere | null;
  _project2DMatrix?: Matrix4 | null;
  _project2DRefKey?: string | number | null;
  _project2DReference?: Cartesian3 | null;
  _customShader?: CustomShaderResourcesLike | null;
  // Memoized per-model IBL entries array plus the five resolved identities
  // that produced it (see getOrCreateModelIBLEntries).
  _iblEntriesMemo?: IBLEntriesMemo;
  deformDispatcher?:
    | import("./WebGPUModelDeformDispatcher.js").WebGPUModelDeformDispatcher
    | null;
  _pointCloudBridgeAdapters?: Record<string, unknown>;
  _imageryDraping?:
    import("./WebGPUModelImageryDraping.js").ModelImageryDrapingState | null;
}

export interface IBLEntriesMemo {
  diffuseView: GPUTextureView;
  specularView: GPUTextureView;
  sampler: GPUSampler;
  shBuffer: GPUBuffer;
  brdfLutView: GPUTextureView;
  entries: GPUBindGroupEntry[];
}

export interface CustomShaderLike {
  mode?: string;
  translucencyMode?: number;
  wgslVertexShaderText?: string;
  wgslFragmentShaderText?: string;
  fragmentShaderText?: string;
  vertexShaderText?: string;
  uniforms?: Record<string, { type?: string; value?: unknown }>;
  _textureManager?: {
    getTexture(name: string): {
      _texture?: StubTextureWrapper | null;
    } | null;
  } | null;
}

export interface SceneGraphLike {
  _runtimeNodes?: RuntimeNodeLike[];
  _computedModelMatrix?: Matrix4;
  _computedModelMatrix2D?: Matrix4;
  _boundingSphere2D?: BoundingSphere | null;
}

export interface RuntimeNodeLike {
  runtimePrimitives?: RuntimePrimitiveLike[];
  computedTransform?: Matrix4;
  transform?: Matrix4;
  node?: { instances?: unknown } | null;
  _node?: { instances?: unknown } | null;
  morphWeights?: ArrayLike<number> | null;
  _morphWeights?: ArrayLike<number> | null;
}

export interface GltfPrimitiveLike {
  attributes?: Array<{ semantic?: string; [key: string]: unknown }>;
  featureIds?: Array<{ setIndex?: number; [key: string]: unknown }>;
  mode?: number;
  [key: string]: unknown;
}

export interface RuntimePrimitiveLike {
  boundingSphere2D?: BoundingSphere;
  primitive?: GltfPrimitiveLike | null;
  _primitive?: GltfPrimitiveLike | null;
  backendNeutralDescriptor?: {
    renderState?: Record<string, unknown>;
  } | null;
  drawCommand?: {
    _command?: { renderState?: Record<string, unknown> };
  } | null;
}

export interface ModelLike {
  // Declared so ModelLike satisfies the weak `WebGPUCommandOwner` shape when a
  // Model is passed as a draw command's `owner`.
  constructor?: { name?: string };
  _sceneGraph?: SceneGraphLike;
  modelMatrix: Matrix4;
  backFaceCulling?: boolean;
  classificationType?: number;
  _cull?: boolean;
  _content?: unknown;
  _webgpuPreparationAdmissionGap?: boolean;
  customShader?: CustomShaderLike;
  color?: ColorLike;
  _webgpuCache?: ModelWebGPUCache;
  _silhouetteId?: number;
  splitDirection?: number;
  silhouetteSize?: number;
  silhouetteColor?: ColorLike;
  opaquePass?: number;
  // StyleCommandsNeeded enum (0 ALL_OPAQUE / 1 ALL_TRANSLUCENT /
  // 2 OPAQUE_AND_TRANSLUCENT), or undefined before the feature table realizes.
  styleCommandsNeeded?: number;
  structuralMetadata?: unknown;
  shadows?: number;
  isDestroyed?: () => boolean;
  depthWriteForTranslucentPicking?: boolean;
  clippingPolygons?: ClippingCollectionLike | null;
  clippingPlanes?: ClippingCollectionLike | null;
  _clippingPolygons?: ClippingCollectionLike | null;
  _clippingPlanes?: ClippingCollectionLike | null;
  _boundingSphere?: BoundingSphere | null;
  boundingSphere?: BoundingSphere;
  show?: boolean;
  ready?: boolean;
  allowPicking?: boolean;
  debugWireframe?: boolean;
  lightsFromGltf?: PunctualLightLike[] | boolean;
  lightColor?: Cartesian3;
  isInvisible?: () => boolean;
  featureTableId?: number;
  edgeDisplayMode?: number;
  computedScale?: number;
  colorBlendMode?: number;
  colorBlendAmount?: number;
  _projectTo2D?: boolean;
  _iblReferenceFrameMatrix?: ArrayLike<number> | null;
  _edgeLineWidth?: number;
  _edgeLinePattern?: number;
  environmentMapManager?: EnvironmentMapManagerLike | null;
  _imageBasedLighting?: ImageBasedLightingLike | null;
  imageryLayers?: unknown;
  _modelImagery?: unknown;
  featureTables?: ReadonlyArray<{
    _batchTexture?: {
      _translucentFeaturesLength?: number;
      _hiddenFeaturesLength?: number;
      batchTexture?: { _source?: unknown; source?: unknown; _image?: unknown };
    };
  }>;
}

// Dynamic slots this renderer attaches onto WebGPUDrawCommand instances (read
// back by the shadow-map / scene / velocity passes). Kept as a type-only
// intersection so the emitted JS is unchanged.
export type ModelDrawCommand = WebGPUDrawCommand & {
  _shadowCastLayout?: string;
  _shadowCastTopology?: GPUPrimitiveTopology;
  // The shadow cast pipeline bakes the same topology axis as the color
  // pipeline, so it needs the same second field. Without it a uint16 and a
  // uint32 strip caster would share one cast pipeline entry.
  _shadowCastStripIndexFormat?: GPUIndexFormat;
  _shadowCastCullMode?: GPUCullMode;
  _shadowCastModelUB?: unknown;
  _shadowCastJointMatricesSB?: unknown;
  _shadowCastInstancingSB?: unknown;
  _shadowCastBindGroupCacheHost?: Record<string, unknown>;
  velocityCommand?: unknown;
  derivedCommands?: DrawCommandWithDerivedSlot["derivedCommands"];
  // Set on a silhouette colour command: it draws only where the model's
  // surface commands have not stamped the stencil, so it must draw after
  // every one of them. The frustum loop reads it when it draws a model's
  // transmissive surfaces after the opaque pass.
  _drawsAfterOwnerSurfaces?: boolean;
};

/**
 * Packs and uploads one model-shadow transform only when its exact bytes changed.
 * The host owns both the buffer and the comparison state, so identity nodes can
 * share the model host while articulated nodes retain independent transforms.
 */
