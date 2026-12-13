/// <reference types="@webgpu/types" />
import type { BoundingSphere, Cartesian3, Matrix4 } from "@cesium/core";
import type WebGPUBuffer from "./WebGPUBuffer.js";
import {
  MODEL_CAMERA_UNIFORM_BYTES,
  MODEL_LIGHT_UNIFORM_BYTES,
  type ModelCameraArenaAllocator,
  type ModelCameraBinding,
  type ModelViewLightSlice,
  type WebGPUModelCameraArena,
} from "./WebGPUModelCameraArena.js";
import { ShaderDefine } from "./WebGPUShaderDefines.js";
import type {
  ColorLike,
  CustomShaderLike,
  GPUBufferOrNull,
  GltfPrimitiveLike,
  MaterialInfo,
  ModelCommandShadowFlags,
  ModelDrawCommand,
  ModelLike,
  ModelWebGPUCache,
  PipelineCacheLike,
  PrimitiveGeometry,
  PrimitiveRenderData,
  RuntimeNodeLike,
  RuntimePrimitiveLike,
  WebGPUDrawArgs,
} from "./WebGPUModelTypes.js";

export interface InstancingResourcesLike {
  instanceCount?: number;
  storageBuffer?: GPUBufferOrNull;
}
export interface MorphTargetResourcesLike {
  storageBuffer?: GPUBufferOrNull;
  weightBuffer?: GPUBufferOrNull;
  weightBufferPrev?: GPUBufferOrNull;
}
export interface FeatureIdResourcesLike {
  flags?: number;
  featureIdEntries?: GPUBindGroupEntry[] | null;
}
export interface CaptureRecord {
  indexBuffer?: GPUBufferOrNull;
  indexCount?: number;
  nodeModelMatrix?: Matrix4;
  materialBuffer?: WebGPUBuffer | null;
  textureEntries?: GPUBindGroupEntry[] | null;
  featureIdEntries?: GPUBindGroupEntry[] | null;
  materialDefines?: number;
  metadataWGSL?: string | null;
  metadataClassHash?: number;
  metadataMatTransport?: boolean;
  topology?: GPUPrimitiveTopology;
  stripIndexFormat?: GPUIndexFormat;
  mergedInstanceBG?: GPUBindGroup;
  effectsBG?: GPUBindGroup;
  [key: string]: unknown;
}

export interface CapturePointEffectsConfig {
  options: Record<string, unknown>;
}

export interface ReflectionProxyLike {
  center?: Cartesian3 | null;
  type?: string;
  radius?: number;
  halfExtents?: Cartesian3 | null;
}
export interface EnvironmentMapManagerLike {
  reflectionProxy?: ReflectionProxyLike | null;
  _webgpuIBLDiffuseView?: GPUTextureView | null;
  _webgpuIBLSpecularView?: GPUTextureView | null;
  _webgpuIBLSampler?: GPUSampler | null;
  _webgpuSHBuffer?: GPUBuffer | null;
}

export interface ClippingCollectionLike {
  enabled?: boolean;
  length?: number;
}

export interface CSMRendererLike {
  enabled?: boolean;
  cascadeParamsBuffer?: GPUBuffer;
  cascadeArrayView?: GPUTextureView;
  pcfRadius?: number;
}

export interface SceneCaptureModelsLike {
  frameNumber: number;
  models: Array<{
    model: ModelLike;
    pipelineCache: PipelineCacheLike;
    records: CaptureRecord[];
    capturePointEffects?: CapturePointEffectsConfig;
  }>;
  buildCaptureCommands: unknown;
}

/**
 * Publish exactly one capture record per model per logical frame. Pick and
 * offscreen mini-frames can reuse the scene frame number after the main render;
 * replacing that model's prior record prevents the next environment capture
 * from replaying both stale and freshly-promoted bind entries.
 */

export type EnqueueMipFn = (
  texture: GPUTexture,
  format: GPUTextureFormat,
  mipLevelCount: number,
) => boolean | void;

export type CancelMipFn = (texture: GPUTexture) => void;

export interface ModelRenderContext {
  device: GPUDevice;
  resourceGeneration?: number;
  onDeviceInvalidated?: (callback: () => void) => () => void;
  currentCommandEncoder?: GPUCommandEncoder | null;
  enqueueAfterCommandEncoderSubmit?: (
    encoder: GPUCommandEncoder,
    callback: (submitted: boolean) => void,
  ) => boolean;
  enqueueTextureMipGeneration?: EnqueueMipFn;
  cancelTextureMipGeneration?: CancelMipFn;
  enqueueShadowReceiveUniformRefresh?: (
    uniformBuffer: GPUBuffer,
    shadowMap: object,
  ) => void;
  uniformState: CesiumUniformState;
  /**
   * The context's shared per-frame uniform ring. Null while the device is
   * unavailable; the camera arena degrades to private buffers then.
   */
  uniformAllocator?: ModelCameraArenaAllocator | null;
  /**
   * Mutable model camera/light arena paired with this context's allocator.
   * Immutable cameraBGL identity remains device-generation shared.
   *
   * Null carries the same meaning as a null `uniformAllocator`: the getter on
   * `WebGPUContext` returns null exactly while the device is unavailable
   * (destroyed / terminally lost / torn down). Model draws must degrade by
   * skipping rather than throwing — see {@link resolveModelCameraArenaOwner}.
   */
  modelCameraArena?: WebGPUModelCameraArena | null;
  /**
   * Dead-device markers mirrored from `WebGPUContext` (public-underscore
   * fields there). `resolveModelCameraArenaOwner` reads them to distinguish
   * the documented null-arena degradation above from a structural wiring
   * failure on a healthy device, which must stay loud.
   */
  _isDestroyed?: boolean;
  _isTerminallyLost?: boolean;
  drawingBufferWidth: number;
  drawingBufferHeight: number;
  depthFormat?: GPUTextureFormat;
  scenePipelineFormat?: GPUTextureFormat;
  _sceneColorFormat?: GPUTextureFormat;
  sceneCaptureReflections?: boolean;
  supportsStereoViewport?: boolean;
  _webgpuModelPreparationDiagnosticsEnabled?: boolean;
  _webgpuSceneCaptureModels?: SceneCaptureModelsLike | null;
  _clusteredLightingBuffers?: unknown;
  _msaaSamples?: number;
  _refractionSceneView?: GPUTextureView | null;
  _sceneHasTransmission?: boolean;
  csmRenderer?: CSMRendererLike | null;
  _edgeColorView?: GPUTextureView | null;
  _edgeIdView?: GPUTextureView | null;
  _edgeDepthView?: GPUTextureView | null;
  _globeDepthView?: GPUTextureView | null;
  // Central async render-pipeline cache, threaded into the model pipeline
  // cache so the on-screen color pipeline compiles via
  // `createRenderPipelineAsync`.
  webgpuPipelineCache?:
    import("./WebGPURenderPipelineCache.js").WebGPURenderPipelineCache | null;
}
export interface ImageBasedLightingLike {
  _imageBasedLightingFactor?: { x: number; y: number } | null;
  _webgpuMaxMipLevel?: number;
  _specularEnvironmentMapAtlas?: { _maximumMipmapLevel?: number } | null;
  _webgpuSpecularView?: GPUTextureView | null;
  _webgpuDiffuseView?: GPUTextureView | null;
  _webgpuSampler?: GPUSampler | null;
  _webgpuSHBuffer?: GPUBuffer | null;
  _specularEnvironmentCubeMap?: unknown;
  _webgpuHasSH?: boolean;
  [key: string]: unknown;
}
export interface PunctualLightLike {
  enabled?: boolean;
  lightType?: number;
  type?: number;
  position?: Cartesian3;
  direction?: Cartesian3;
  color?: ColorLike;
  intensity?: number;
  range?: number;
  constantAttenuation?: number;
  linearAttenuation?: number;
  quadraticAttenuation?: number;
  innerConeAngle?: number;
  outerConeAngle?: number;
}
export interface SceneLightsLike {
  length: number;
  get?(index: number): PunctualLightLike;
  pack(dst: Float32Array): ArrayLike<number>;
}
export interface CustomShaderResourcesLike {
  customShader?: CustomShaderLike | null;
  chunk?: string;
  classHash?: number;
  defines?: number;
  uboFields?: unknown;
  textureFields?: Array<{ uniformName: string; [key: string]: unknown }>;
  _boundTextureViews?: Array<GPUTextureView | null>;
  uboBuffer?: GPUBuffer | null;
  uboByteLength?: number;
}

// Constants.

// Camera uniform buffer: mat4(mvpRTE) + mat4(mvRTE) + mat4(normal) +
//   vec3+pad(camHighMC) + vec3+pad(camLowMC) + vec3+pad(camWC) +
//   mat4(previousMvpRTE) + vec3+pad(prevCamHighMC) + vec3+pad(prevCamLowMC) +
//   mat4(previousViewProjection) + vec4(hdrControl)  = 416 bytes.
// The previous-frame matrix and camera split sit immediately before
// `previousViewProjection`, which keeps its tail position for TAA /
// motion-vector reprojection; 16-byte alignment is preserved (26 vec4s).
// The width also drives the layout's `minBindingSize`, so it lives with the
// arena that owns the layout and is re-exported here for the existing call
// sites.
export const CAMERA_UNIFORM_SIZE = MODEL_CAMERA_UNIFORM_BYTES;
// Material uniform buffer: mat4(model) + vec4(baseColor) + vec3+f(emissive+metallic)
//   + 4f(rough/alpha/normal/occ) + u32(flags) + 3f(specRGB) + f(gloss) +
//   4f(diffuseRGBA) + 3f(padding) + ... = expanded for KHR extensions.
// 768 bytes = 192 floats. Layout:
//   floats   0-15 : modelMatrix          (mat4x4)
//   floats  16-19 : baseColorFactor      (vec4)
//   floats  20-23 : emissiveFactor + metallicFactor
//   floats  24-27 : roughness/alphaCutoff/normalScale/occlusionStrength
//   floats  28    : materialFlags        (u32 stored as float bits)
//   floats  29-31 : specularFactor       (vec3)
//   floats  32    : glossinessFactor
//   floats  33-36 : diffuseFactor        (vec4)
//   floats  37    : texCoordFlags        (u32)
//   floats  38-39 : padding — carries the splitter lanes: 38 =
//                   model.splitDirection (-1/0/+1), 39 = czm_splitPosition
//                   in framebuffer pixels. Read only by the
//                   `//>>ifdef MODEL_SPLIT_ENABLED` FS blocks.
//   floats  40-43 : pickColor            (vec4)
//   floats  44-55 : baseColor texture transform (3 padded vec4 cols)
//   floats  56-67 : normal texture transform
//   floats  68-79 : metallicRoughness texture transform
//   floats  80-91 : emissive texture transform
//   floats  92-103: occlusion texture transform
//   floats 104    : textureTransformFlags (u32)
//   floats 105-107: padding — carries the silhouette lanes in the
//                   silhouette-variant buffer: 105 = expandX, 106 = expandY,
//                   107 = silhouette-pass flag. Zero in the primary buffer.
//
// Each KHR extension occupies a contiguous 8-float (32-byte) slot at a
// 16-byte boundary so the WGSL std140 layout matches without internal
// padding. Factors only — texture readers are resolved through the existing
// texture binding path, since adding the per-extension sampled textures
// requires a bind-group restructure.
//
//   floats 108-115: clearcoat   (factor, roughness, normalScale, _, _, _, _, _)
//                   The trailing four (112-115) carry silhouetteColor RGBA in
//                   the silhouette-variant buffer; zero in the primary buffer.
//   floats 116-123: specular    (factor, colorR, colorG, colorB, _, _, _, _)
//   floats 124-131: anisotropy  (strength, rotation, _, _, _, _, _, _)
//   floats 132-139: iridescence (factor, ior, thickMin, thickMax, _, _, _, _)
//   floats 140-147: sheen       (colorR, colorG, colorB, roughness, _, _, _, _)
//   floats 148-155: volume      (thickness, attenDistance, attColorR, attColorG, attColorB, _, _, _)
//   floats 156-171: previousModelMatrix (mat4x4), for TAA reprojection
//   floats 172-175: motionFlags         (vec4: enabled, scale, _, _)
//   floats 176-179: tileBatchFlags      (vec4: passClass, opaqueThreshold, _, _)
//   floats 180-183: transmissionFactors  (vec4: factor, ior, _, _)
//   floats 184-187: reserved (_pad_reserved8) — carries model.color RGBA.
//                   The blend scalar rides motionFlags.w (float 175). Read
//                   only by the `//>>ifdef MODEL_HAS_COLOR` FS blocks;
//                   zero-filled otherwise.
//   floats 188-191: reserved (texture transform extensions for KHR slots,
//                             KHR_materials_pbrSpecularGlossiness lookups, etc.)
export const MATERIAL_UNIFORM_SIZE = 768;
// Light uniform buffer layout. Each per-light record is 20 floats; the four
// beyond the base 16 carry the spot direction:
//   bytes 0-63   : sun + ambient + IBL block (16 floats)
//                  - 0-3   sunDirectionEC (vec3+pad)
//                  - 4-7   sunColor (vec3) + sunIntensity
//                  - 8-11  ambientColor (vec3+pad)
//                  - 12-15 iblDiffuseFactor, iblSpecularFactor, iblMaxMipLevel, iblHasSH
//   bytes 64-79  : punctual header (4 floats)
//                  - 16    punctualLightCount (i32 stored as f32)
//                  - 17-19 padding
//   bytes 80-719 : 8 punctual lights * 20 floats = 160 floats
//                  Per-light layout matches `LightCollection.pack()`:
//                  - +0..2  world direction OR camera-relative position xyz
//                  - +3     lightType (0=DIR, 1=POINT, 2=SPOT)
//                  - +4..6  color rgb
//                  - +7     intensity
//                  - +8     range
//                  - +9..11 const/linear/quadratic attenuation
//                  - +12..13 inner/outer cone angles (radians)
//                  - +14..15 padding
//                  - +16..18 spotDirection xyz (spot lights only)
//                  - +19    padding
//   bytes 720-767: iblReferenceFrameMatrix (mat3x3). 3 vec4-padded columns:
//                  col0 @ floats 180-182, col1 @ 184-186, col2 @ 188-190.
//   bytes 768-863: reflection proxy block for environment parallax.
//                  - 768-783 (floats 192-195) reflectionProxyControl (vec4):
//                       x=mode (0 off / 1 box / 2 sphere), y=sphere radius, zw pad
//                  - 784-799 (floats 196-198+pad) proxyCenter (vec3) — camera-
//                       relative world (centerWC - cameraWC), meters
//                  - 800-815 (floats 200-202+pad) proxyHalfExtents (vec3) —
//                       world-axis-aligned box half-extents, meters
//                  - 816-863 (floats 204-215) eyeToWorldRotation (mat3x3):
//                       3 vec4-padded columns @ floats 204-206 / 208-210 / 212-214
// Total: 64 + 656 + 48 + 96 = 864 bytes. Keep in sync with struct
// LightUniforms in ModelPBRComplete.wgsl.
//
// The width itself lives with the arena that binds it (group 0 binding 1
// declares it as `minBindingSize`), so there is exactly one number to keep in
// lockstep with the WGSL struct.
export const LIGHT_UNIFORM_SIZE = MODEL_LIGHT_UNIFORM_BYTES;

// materialFlags bit for skinning (bit 13 = 8192)
export const FLAG_HAS_SKINNING = 8192;
// materialFlags bit for instancing (bit 15 = 32768)
export const FLAG_HAS_INSTANCING = 32768;

// Aggregate mask of all KHR-extension bits the FS gates on. Mirrors the
// FLAG_HAS_* constants in ModelPBRComplete.wgsl (bits 19-25). When the
// material's flags AND this mask is zero, the renderer routes through the
// basic shader/BGL/pipeline-layout variant — bindings 12-25 of the
// materialBGL are stripped, dropping the sampled-texture count from 23 to 10
// so the pipeline fits within the WebGPU spec floor
// `maxSampledTexturesPerShaderStage = 16`.
//
// Scalability note: this is a coarse OR — any KHR bit set routes through the
// full variant. The architecture (manifest-driven BGL builder + per-variant
// pipeline cache + per-variant shader-module cache, all keyed on
// `materialDefines: number`) supports per-extension granular splits without
// further refactoring. Once the WGSL ifdefs are split per-extension, this
// helper can return a granular `materialDefines` such as
// `MODEL_HAS_KHR_SPECULAR | MODEL_HAS_KHR_CLEARCOAT`, and the cache will build
// a minimal layout for that exact subset that fits a 16-texture device even
// when the asset uses some KHR extensions.
export const FLAG_HAS_KHR_MASK =
  524288 | // FLAG_HAS_CLEARCOAT (bit 19)
  1048576 | // FLAG_HAS_SPECULAR_EXT (bit 20)
  2097152 | // FLAG_HAS_ANISOTROPY (bit 21)
  4194304 | // FLAG_HAS_IRIDESCENCE (bit 22)
  8388608 | // FLAG_HAS_SHEEN (bit 23)
  16777216 | // FLAG_HAS_VOLUME (bit 24)
  33554432; // FLAG_HAS_TRANSMISSION (bit 25)

/**
 * Computes the `materialDefines` bitmask for a primitive given its material
 * flags. The pipeline cache, BGL builder and shader-module cache all key on
 * this value.
 *
 * The result is binary: `0` (basic, no KHR — fits the 16-sampled-texture spec
 * floor) or `MODEL_HAS_KHR_TEXTURES` (full, all KHR bindings present — needs
 * the device to opt `maxSampledTexturesPerShaderStage` up past the spec
 * floor).
 *
 * Once the WGSL ifdefs are split per-KHR-extension and a
 * `MODEL_HAS_KHR_SPECULAR` / `MODEL_HAS_KHR_CLEARCOAT` set of `ShaderDefine`
 * bits exists, this function can return the exact OR of the bits the
 * primitive's flags activate, and the cache can build a minimal layout fitting
 * within `device.limits.maxSampledTexturesPerShaderStage`.
 *
 * @private
 * @param {number} materialFlags
 * @returns {number}
 */
export function computeMaterialDefines(materialFlags: number): number {
  if ((materialFlags & FLAG_HAS_KHR_MASK) !== 0) {
    return ShaderDefine.MODEL_HAS_KHR_TEXTURES;
  }
  return 0;
}

/** The two work counters {@link prepareModelViewLightSlice} touches. */
export interface ModelLightWorkCounters {
  lightPacks: number;
  lightWrites: number;
}

export type PreviousMatrixHost = {
  prevModelMatrix?: Matrix4 | null;
  prevNodeModelMatrix?: Matrix4 | null;
};

/**
 * Resolved per-model IBL identities. These five identities fully determine the
 * group-1 IBL bind-group entries (bindings 33-38). A stable identity tuple lets
 * {@link getOrCreateModelIBLEntries} hand back a byte-identical entries array
 * whose object identity is stable across settled frames, which in turn lets the
 * merged-material bind-group cache key on a single array reference.
 * @private
 */
export interface ResolvedModelIBL {
  diffuseView: GPUTextureView;
  specularView: GPUTextureView;
  sampler: GPUSampler;
  shBuffer: GPUBuffer;
  brdfLutView: GPUTextureView;
}

/**
 * The IBL sources a model resolves to, before the pipeline cache substitutes
 * its neutral placeholders. `hasActiveSH` says whether the SH buffer chosen
 * here is a coefficient-carrying buffer rather than a zeroed placeholder --
 * the same distinction the shader draws when `sh.control.w` sends it to the
 * analytic spherical-harmonics branch instead of the irradiance cubemap.
 * @private
 */
export interface ResolvedModelIBLSource {
  diffuseView: GPUTextureView | null | undefined;
  specularView: GPUTextureView | null | undefined;
  sampler: GPUSampler | null | undefined;
  shBuffer: GPUBuffer | null | undefined;
  hasActiveSH: boolean;
}

export interface ModelFramePreparationWork extends ModelLightWorkCounters {
  preparationRuns: number;
  temporalHistoryResets: number;
  customShaderPreparations: number;
  effectsPreparations: number;
  cameraPacks: number;
  cameraWrites: number;
  materialPacks: number;
  materialUploads: number;
  commandsEmitted: number;
}

export interface ModelFrameSetupState {
  model: ModelLike;
  frameState: CesiumFrameState;
  pipelineWarmupOnly: boolean;
  context: ModelRenderContext;
  resetTemporalHistory: boolean;
  preparationWork: ModelFramePreparationWork | undefined;
  commandListStart: number;
  commandList: unknown[];
  device: GPUDevice;
  cache: ModelWebGPUCache;
  enqueueMip: EnqueueMipFn | undefined;
  pipelineCache: PipelineCacheLike;
  captureRecords: CaptureRecord[] | null;
  isClassifier: boolean;
  colorShadowFlags: ModelCommandShadowFlags;
  nonColorShadowFlags: ModelCommandShadowFlags;
  styledTranslucentShadowFlags: ModelCommandShadowFlags;
  shadowCastingActive: boolean;
  shadowCameraPositionWC: Cartesian3;
  modelSplitDirection: number;
  modelSplitPositionPx: number;
  modelColor: ColorLike | undefined;
  modelHasColor: boolean;
  modelColorBlend: number;
  modelHasSilhouette: boolean;
  silhouetteStencilRef: number;
  silhouetteExpandX: number;
  silhouetteExpandY: number;
  silhouetteTranslucent: boolean;
  silhouetteColorCommands: ModelDrawCommand[];
  projectTo2DActive: boolean;
  modelMatrix: Matrix4;
  commandBoundingVolume: BoundingSphere | undefined;
  idlDuplicateActive: boolean;
  idlShiftAmount2D: number;
  runtimeNodes: Array<RuntimeNodeLike | null | undefined>;
  rootCameraPreparedThisFrame: boolean;
  rootCameraBinding: ModelCameraBinding | undefined;
  modelLightSlice: ModelViewLightSlice | undefined;
  rootShadowCastUniformReady: boolean;
  rootShadowCastModelUB: WebGPUBuffer | undefined;
}

export interface ModelNodeIterationState {
  nodeIdx: number;
  runtimeNode: RuntimeNodeLike;
  prims: RuntimePrimitiveLike[];
  transformIsIdentity: boolean;
  nodeModelMatrix: Matrix4;
  isNegativeScale: boolean;
  frontFace: GPUFrontFace;
  project2DActive: boolean;
  project2DNodeWorld: Matrix4 | undefined;
  hasSkinning: boolean;
  nodeJointBuffer: GPUBufferOrNull;
  nodePrevJointBuffer: GPUBufferOrNull;
  hasInstancing: boolean;
  instanceBuffer: GPUBufferOrNull;
  instanceCount: number;
  prevNodeModelMatrixForPack: Matrix4;
  nodeIdlCameraBG: GPUBindGroup | null;
  nodeIdlCameraOffsets: number[] | null;
  nodeIdlModelMatrix2D: Matrix4 | null;
  nodeIdlBoundingSphere2D: BoundingSphere | null;
  nodeCameraBG: GPUBindGroup | null | undefined;
  nodeCameraOffsets: number[] | undefined;
  nodeShadowCastUniformReady: boolean;
  nodeShadowCastModelUB: WebGPUBuffer | undefined;
}

export interface ModelPrimitivePrepState {
  rp: RuntimePrimitiveLike;
  primKey: string;
  geometry: PrimitiveGeometry;
  glTFPrimitive: GltfPrimitiveLike | undefined;
  matInfo: MaterialInfo;
  primCache: PrimitiveRenderData;
  effectiveCullDisabled: boolean;
  frontFace: GPUFrontFace;
  primHasSkinning: boolean;
  primHasMorphTargets: boolean;
  pickDemand: boolean;
  pickColor: ColorLike | undefined;
  motionEnabled: boolean;
  passClass: number;
  featureIdEntries: GPUBindGroupEntry[] | null;
  featureIdRes: FeatureIdResourcesLike | undefined;
  vertexBuffers: GPUBuffer[];
  edgeDisplayMode: number;
  suppressSurfaceForEdgesOnly: boolean;
  drawPasses: number[];
  modelRenderState: Record<string, unknown> | undefined;
  iblEntries: GPUBindGroupEntry[];
  mergedMaterialBG: GPUBindGroup;
  mergedInstanceBG: GPUBindGroup;
}

export interface ModelPrimitiveColorResult {
  primaryPass: number;
  webgpuCmdArgs: WebGPUDrawArgs;
  webgpuCmd: ModelDrawCommand;
}
