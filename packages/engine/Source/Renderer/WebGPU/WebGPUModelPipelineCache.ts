/**
 * Manages GPU render pipeline variants for glTF Model rendering.
 * Pipelines vary by: alpha mode (OPAQUE/MASK/BLEND), cull mode (back/none),
 * and presentation format.
 *
 * All variants share the same vertex layout (7 attribute slots) and the
 * 4 bind group layouts composed from device-shared model layouts:
 *   Group 0 — camera uniform buffer and model/view light uniform buffer,
 *             per frame, both dynamic-offset.
 *   Group 1 — merged material uniform buffer, 24 PBR and KHR textures, and
 *             7 featureId entries, per material.
 *   Group 2 — merged joint matrices, morph deltas, morph weights and instance
 *             transforms, per instance vertex.
 *   Group 3 — the effects layout shared with globe and primitive: shadow,
 *             clipping, atmosphere, CSM, edges and globe depth.
 *
 * Eight logical groups are consolidated into these four to fit the WebGPU
 * spec-mandated `maxBindGroups: 4` limit.
 *
 * Skinning support: joints0 (vec4<u32>) and weights0 (vec4<f32>) are always
 * present in the vertex layout. Non-skinned primitives bind default zero
 * buffers via the merged group 2. Joint matrices ride storage at group
 * 2 binding 0; morph deltas at binding 1; morph weights at binding 2;
 * instance transforms at binding 3.
 *
 * @private
 * @module WebGPUModelPipelineCache
 */

import defined from "../../Core/defined.js";
import ModelPBRCompleteWGSL from "../../Shaders/WebGPU/Model/ModelPBRComplete.js";
// The silhouette inflate/colour helper chunk, prepended to the module source
// only when the MODEL_SILHOUETTE bit is active.
import ModelSilhouetteStageWGSL from "../../Shaders/WebGPU/Model/ModelSilhouetteStage.js";
// Flat-magenta fallback shader for a model PBR pipeline that failed validation.
import ErrorPipelineWGSL from "../../Shaders/WebGPU/Model/ErrorPipeline.js";
// The Forward+ clustered lighting fragment chunk, prepended to the model PBR
// shader source unconditionally so the `@group(3)` binding declarations at
// slots 18 to 22 and the `evalClusteredLights()` function are available. Those
// bindings live on the existing effects layout, and runtime enabling is gated
// by `clusterParams.activeLightCount.x`, which is zero when there are no lights
// or clustered lighting is disabled, so the chunk early-outs.
import ClusteredLightingChunk from "../../Shaders/WebGPU/chunks/structs/ClusteredLighting.js";
// Preprocess the composed colour source, with LOG_DEPTH cleared, for the model
// OIT accumulation variant. The module cache preprocesses internally, but the
// OIT path needs the concrete WGSL to hand to `injectOITOutput`.
import { preprocess as preprocessShaderSource } from "./WebGPUShaderPreprocessor.js";
// The topology axis — topology plus stripIndexFormat — has one home. This file
// neither spells those two fields out nor builds the key segment itself.
import {
  MODEL_TOPOLOGY_TRIANGLE_LIST,
  modelPrimitiveState,
  modelTopologyRealizationFrom,
} from "./WebGPUModelTopology.js";
import type { ModelTopologyRealization } from "./WebGPUModelTopology.js";
import type { WebGPUPipelineConfig } from "./WebGPUDrawCommand.js";
import { getEffectsBindGroupLayout } from "./WebGPUEffectsBindGroup.js";
// Group-token substitution for the ClusteredLighting chunk. Model PBR's effects
// layout is always at group 3.
import { substituteClusteredLightingGroup } from "./WebGPUClusteredLightingBGL.js";
// Scene-framebuffer target helper, used for the colour and classification
// pipelines. The pick, hover, precise-pick and velocity pipelines stay
// single-target.
import { makeSceneFBTargets } from "./WebGPUSceneFBTargetHelpers.js";
// The snap payload attachment format lives in the shared encoding module so the
// pipeline target and the framebuffer attachment cannot drift. WebGPU validates
// that pairing at draw time rather than creation time, so a drift would surface
// only when a snap actually runs.
import { SNAP_PAYLOAD_FORMAT } from "./WebGPUSnapPayload.js";
// The generated-chunk class axis of the pipeline key. Two primitives of one
// model can share a material identity and still need different modules, because
// the metadata and customShader chunks are generated per class.
import { buildModelMetadataVariantKey } from "./WebGPUModelMetadataVariantKey.js";
import { ShaderDefine, ShaderSourceId } from "./WebGPUShaderDefines.js";
import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";
// The central render-pipeline cache. The on-screen model colour pipeline
// resolves through its `createRenderPipelineAsync` path behind a ready-gate,
// rather than a synchronous `device.createRenderPipeline` mid-draw, mirroring
// the globe's `resolveGlobePipelineEntry`.
//
// Pick, velocity, classification, capture, silhouette and depth-write stay
// synchronous: a frame still cooking its pipelines must not return a wrong pick
// or skip a pass that has to run.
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
// Property-texture and property-table binding numbers, shared with the codegen
// and the renderer so the layout, the shader and the bind-group entries agree.
import {
  PROPERTY_TEXTURE_BINDING_BASE,
  PROPERTY_TEXTURE_SAMPLER_BINDING,
  MAX_PROPERTY_TEXTURES,
  PROPERTY_TABLE_BINDING,
  PROPERTY_TABLE_SAMPLER_BINDING,
} from "./WebGPUModelMetadata.js";
import {
  getCaptureVariantPipeline,
  getClassificationVariantPipeline,
  getDepthWriteModelPipeline,
  getPickHoverVariantPipeline,
  getPickMetadataVariantPipeline,
  getPickPrecisePass1VariantPipeline,
  getPickPrecisePass2VariantPipeline,
  getSilhouetteColorVariantPipeline,
  getSilhouetteModelVariantPipeline,
  getVelocityVariantPipeline,
  updateModelColorFlag,
  updateModelLogDepth,
  updateModelPickLogDepth,
  updateModelSceneFormat,
  updateModelSilhouette,
  updateModelSplit,
} from "./WebGPUModelVariantStateAndGetters.js";
import {
  clampToPickFormat,
  createPickPipeline,
  createSnapPipeline,
} from "./WebGPUModelDerivedPipelineBuilders.js";
import {
  MATERIAL_DEFINE_MASK,
  type TextureReaderLike,
  _mapGLFilter,
  _mapGLMinFilter,
  _mapGLWrap,
  buildMaterialBGL,
  computeKey,
  topologyVariantKey,
} from "./WebGPUModelMaterialBGLAndSamplers.js";
import {
  ALPHA_BLEND,
  ALPHA_MASK,
  ALPHA_OPAQUE,
  buildColorPipelineDescriptor,
} from "./WebGPUModelVertexAndColorBuilders.js";

const _modelShaderModuleCaches = new WeakMap<
  GPUDevice,
  WebGPUShaderModuleCache
>();

function getModelShaderModuleCache(device: GPUDevice): WebGPUShaderModuleCache {
  let cache = _modelShaderModuleCaches.get(device);
  if (!cache) {
    cache = new WebGPUShaderModuleCache(device);
    _modelShaderModuleCaches.set(device, cache);
  }
  return cache;
}

/**
 * Debug-only aggregate counters for the WebGPU model pick-emission path:
 * how many primitives skip their on-screen colour command because its
 * pipeline is still compiling, how many pick draw commands are actually
 * emitted independently, how often
 * {@link WebGPUModelPipelineCache#getPickPipeline} is
 * called, and the summed wall time spent inside the synchronous
 * {@link createPickPipeline} builder below. Every read and write of this
 * object is confined to a `pragmas.debug` block, so the storage and its
 * reads/writes disappear from a production bundle; the snapshot accessor at
 * the bottom of this section remains in production as an
 * always-`undefined`-returning fallback (see its own docstring).
 *
 * The counters are process-wide rather than per `WebGPUContext`: the
 * per-`Model` pipeline cache instance that calls into these has no handle
 * back to the context that owns it, so a per-context split would need a
 * context reference threaded through this class's constructor. That is a
 * larger change than this instrumentation makes; a process-wide count is
 * still meaningful for the single-context sessions these counters are read
 * from today.
 */
interface WebGPUModelPickDebugCounters {
  /** Primitive colour commands skipped because their pipeline had not resolved yet. */
  readyGateSkipsThisFrame: number;
  /** Pick draw commands emitted this frame. */
  pickCommandsEmittedThisFrame: number;
  /**
   * The frame number the two per-frame fields above are current for. Set by
   * {@link resetModelPickDebugCountersForFrame}, called once per frame from
   * `WebGPUContext#beginFrame`. A published, if secondary, field: it is what
   * lets a caller confirm the two per-frame counters above are being read
   * for the frame they expect rather than a stale one.
   */
  countersFrameNumber: number;
  /** Cumulative calls to {@link WebGPUModelPipelineCache#getPickPipeline}. */
  getPickPipelineCalls: number;
  /** Cumulative wall time, in milliseconds, spent inside {@link createPickPipeline}. */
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

/**
 * Rolls the two per-frame counters over to zero for `frameNumber`. Called
 * exactly once per frame, from `WebGPUContext#beginFrame` immediately after
 * `this._frameCount++` — the renderer's existing per-frame-statistics reset
 * point (the same place `_drawCallCount` and `_triangleCount` reset). NOT
 * called from the record functions below: resetting lazily, only when an
 * event happens to occur, would leave a frame with zero ready-gate skips and
 * zero pick emissions still showing the PREVIOUS frame's nonzero values —
 * exactly backwards for a counter whose zero is itself informative.
 */
function resetModelPickDebugCountersForFrame(frameNumber: number): void {
  //>>includeStart('debug', pragmas.debug);
  modelPickDebugCounters.countersFrameNumber = frameNumber;
  modelPickDebugCounters.readyGateSkipsThisFrame = 0;
  modelPickDebugCounters.pickCommandsEmittedThisFrame = 0;
  //>>includeEnd('debug');
}

/**
 * Records one primitive whose colour command was skipped by the ready gate
 * this frame because its colour pipeline was still compiling. An independently
 * emitted pick command does not change that colour-skip count. Frame rollover
 * is handled entirely by
 * {@link resetModelPickDebugCountersForFrame} at the renderer's frame
 * boundary; this function only ever increments.
 */
function recordModelPickReadyGateSkip(): void {
  //>>includeStart('debug', pragmas.debug);
  modelPickDebugCounters.readyGateSkipsThisFrame++;
  //>>includeEnd('debug');
}

/**
 * Records one pick draw command emitted this frame. Frame rollover is
 * handled entirely by {@link resetModelPickDebugCountersForFrame} at the
 * renderer's frame boundary; this function only ever increments.
 */
function recordModelPickCommandEmitted(): void {
  //>>includeStart('debug', pragmas.debug);
  modelPickDebugCounters.pickCommandsEmittedThisFrame++;
  //>>includeEnd('debug');
}

/** Records one {@link WebGPUModelPipelineCache#getPickPipeline} call. */
function recordGetPickPipelineCall(): void {
  //>>includeStart('debug', pragmas.debug);
  modelPickDebugCounters.getPickPipelineCalls++;
  //>>includeEnd('debug');
}

/** Adds one {@link createPickPipeline} build's wall time to the running sum. */
function recordCreatePickPipelineWallTime(elapsedMs: number): void {
  //>>includeStart('debug', pragmas.debug);
  modelPickDebugCounters.createPickPipelineWallTimeMs += elapsedMs;
  //>>includeEnd('debug');
}

/**
 * Snapshot accessor consumed by `WebGPUContext#getRendererStatistics`. The
 * storage above and every read/write of it are confined to
 * `pragmas.debug` blocks and so disappear from a production bundle; THIS
 * FUNCTION remains in production, as a fallback that always returns
 * `undefined` once its own `pragmas.debug` block is stripped — callers
 * already treat every `getRendererStatistics` field as optional for exactly
 * this reason (the field is simply absent from the published snapshot in
 * production, never present-but-wrong).
 */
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
  // Type-only field declarations. Every field is `declare` so nothing is
  // emitted at runtime — the constructor's assignments remain the sole runtime
  // writes, keeping the compiled output byte-identical to the equivalent
  // untyped JavaScript.
  declare _device: GPUDevice;
  // Recovery ownership. `_device` alone is insufficient when a context
  // rebuilds native resources on the same physical device object.
  declare _resourceGeneration: number;
  declare _presentationFormat: GPUTextureFormat;
  // The pick-family pipelines' colour target format, mirrored from
  // `context.pickPipelineFormat` on every scene-format generation bump. It
  // equals `_presentationFormat` in SDR and stays an 8-bit unorm when the
  // scene target is float or HDR.
  declare _pickFormat: GPUTextureFormat;
  declare _depthFormat: GPUTextureFormat;
  declare _sampleCount: number;
  declare _sceneFormatGeneration: number;
  // Invalidates every asynchronous publication owned by this cache. Native
  // validation scopes can settle after a mode clear or destroy; callbacks
  // captured under an older epoch must not repopulate maps or allocate an
  // error pipeline against a stale device generation.
  declare _lifecycleEpoch: number;
  declare _pipelines: Map<string | number, GPURenderPipeline>;
  // The central async render-pipeline cache, shared across renderer instances
  // on the same device, plus the per-key in-flight set backing the colour
  // pipeline's ready-gate. Null when no central cache is available, in which
  // case the synchronous build path runs instead.
  declare _centralPipelineCache: WebGPURenderPipelineCache | null;
  declare _pendingColorPipelines: Map<
    string | number,
    Promise<GPURenderPipeline>
  >;
  declare _errorShaderModule: GPUShaderModule | null;
  declare _errorPipelines: Map<string | number, GPURenderPipeline>;
  declare _errorSwapGeneration: number;
  declare _pickPipelines: Map<string | number, GPURenderPipeline>;
  // The snapping-pass pipeline cache. Same key shape as `_pickPipelines`;
  // populated only for models in a scene whose app has called `Scene.snap` at
  // least once. Cleared wherever `_pickPipelines` is, because it shares the
  // pick-fleet log-depth state and the pipeline layout.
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
  // The pick fleet carries its own log-depth switch, separate from the scene
  // one, mirrored from `context._pickLogDepthWriteEnabled` by
  // `maybeUpdateForPickLogDepth()` each frame. The three pick fragment entries,
  // and the two BLEND precise-pass pipelines that reuse `fragmentPickMain`,
  // compile their module with LOG_DEPTH gated by this flag rather than the
  // scene `_logDepthEnabled`, so the shared pick framebuffer stays uniformly
  // hyperbolic or uniformly logarithmic across the whole fleet. It defaults to
  // false, leaving the pick modules without a LOG_DEPTH define and the pick
  // pipelines hyperbolic.
  declare _pickLogDepthEnabled: boolean;
  declare _splitEnabled: boolean;
  declare _modelColorEnabled: boolean;
  declare _silhouetteEnabled: boolean;
  declare _materialBGL_basic: GPUBindGroupLayout;
  declare _pipelineLayout_basic: GPUPipelineLayout;
  declare _shaderModule_basic: GPUShaderModule;
  declare _materialBGL: GPUBindGroupLayout;
  declare _pipelineLayout: GPUPipelineLayout;
  declare _shaderModule: GPUShaderModule;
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
  declare _defaultInstanceBG: GPUBindGroup;
  declare _defaultFeatureUniformBuffer: GPUBuffer;
  declare _defaultFeatureIdEntries: () => GPUBindGroupEntry[];

  // Alpha-mode constants, assigned as static properties below the class.
  declare static ALPHA_OPAQUE: number;
  declare static ALPHA_MASK: number;
  declare static ALPHA_BLEND: number;

  /**
   * @param {GPUDevice} device
   * @param {string} presentationFormat - e.g., "bgra8unorm"
   * @param {string} depthFormat - e.g., "depth24plus-stencil8"
   * @param {number} resourceGeneration - exact context resource generation
   */
  constructor(
    device: GPUDevice,
    presentationFormat: GPUTextureFormat,
    depthFormat: GPUTextureFormat,
    // The central async pipeline cache from the context
    // (`context.webgpuPipelineCache`). Optional, and defaulted to null, so
    // three-argument call sites and the synchronous fallback path are
    // unaffected; when present, the on-screen colour pipeline resolves through
    // it via `createRenderPipelineAsync`.
    centralPipelineCache: WebGPURenderPipelineCache | null = null,
    resourceGeneration = 0,
  ) {
    this._device = device;
    this._resourceGeneration = resourceGeneration;
    this._centralPipelineCache = centralPipelineCache;
    this._pendingColorPipelines = new Map();
    this._presentationFormat = presentationFormat;
    // A construction-time clamp; the authoritative `context.pickPipelineFormat`
    // is mirrored on the first `maybeUpdateForSceneFormat`, which the
    // generation sentinel of −1 below guarantees will run.
    this._pickFormat = clampToPickFormat(presentationFormat);
    this._depthFormat = depthFormat;
    // The MSAA sample count, tracked alongside the format generation. When
    // `WebGPUSceneRenderer.prepareFrame` sets `context._msaaSamples`, the
    // generation counter bumps, this cache wipes on the next
    // `maybeUpdateForSceneFormat`, and `createPipeline` reads the new sample
    // count to bake into the freshly-created pipelines. The initial value of 1
    // matches the default of `WebGPUContext._msaaSamples`.
    this._sampleCount = 1;
    // The scene pipeline format generation last applied, so a runtime HDR or
    // canvas-format change can invalidate every cached pipeline: colour, pick,
    // depth-write and velocity. Pipelines have their fragment target format
    // baked in at creation, so without invalidation the cached entries would
    // produce validation errors against the recreated scene framebuffer. The
    // -1 sentinel makes the first call to `maybeUpdateForSceneFormat`
    // unconditionally write the current generation without a clear.
    this._sceneFormatGeneration = -1;
    this._lifecycleEpoch = 0;
    this._pipelines = new Map();
    // Flat-magenta error pipelines, one per pipeline-layout variant `md`,
    // substituted into `_pipelines` when a colour pipeline fails validation.
    // The shared error shader module is built lazily on first failure.
    this._errorShaderModule = null;
    this._errorPipelines = new Map();
    // Bumped each time a color pipeline is swapped to its magenta fallback, so
    // the model renderer (which caches the pipeline reference per primitive) can
    // detect the swap and re-fetch. Exceptional path — only changes on failure.
    this._errorSwapGeneration = 0;
    // The pick pipeline cache, keyed by the same (alphaMode, doubleSided) pair
    // as `_pipelines`. Each pick pipeline shares the layout and vertex stage of
    // its colour sibling, and differs only in the fragment entry and the
    // no-blend target state.
    this._pickPipelines = new Map();
    // The snapping-pass pipelines, keyed like the pick cache. Stays empty until
    // an app calls `Scene.snap`.
    this._snapPipelines = new Map();
    // The depth-write variant cache, populated lazily for translucent commands
    // tagged with `depthForTranslucentClassification`. It uses the same
    // (alphaMode, doubleSided) key shape as `_pipelines`, so a translucent
    // BLEND primitive that also needs depth-write gets a separate pipeline that
    // writes depth. The two variants share layout, vertex, fragment and blend
    // state; only `depthWriteEnabled` differs. `_pipelines` cannot hold both,
    // because its key would collide for the same (alphaMode, doubleSided).
    this._depthWritePipelines = new Map();
    // The velocity pipeline cache, with the same (alphaMode, doubleSided) key
    // shape as the colour cache. Entries are built on demand the first frame
    // temporal antialiasing is enabled for any primitive carrying a given
    // (alphaMode, doubleSided) identity, so a static scene with antialiasing
    // off never constructs a velocity pipeline.
    this._velocityPipelines = new Map();
    // The classification pipeline cache. It is built on demand the first frame
    // a model with `classificationType !== undefined` reaches the feature
    // renderer; models without a classification type, the common case, never
    // construct a classification pipeline.
    this._classificationPipelines = new Map();

    // Silhouette two-pass pipeline caches
    // (WebGL `deriveSilhouetteModelCommand` / `deriveSilhouetteColorCommand`
    // parity). Keyed by `"computeKey(alphaMode, doubleSided, md):variantFlag"`
    // strings — the variant flag is `isInvisible` for the model (stencil-
    // write) pass and `translucent` for the colour pass. Built lazily the
    // first frame a model with `silhouetteSize > 0` reaches the FR;
    // models without silhouettes (the default) never construct either.
    this._silhouetteModelPipelines = new Map();
    this._silhouetteColorPipelines = new Map();

    // The translucent-pick pipeline slots. Built lazily, and only allocated
    // for primitives whose owning app calls `scene.pickHover` or
    // `scene.pickPrecise`. The default `scene.pick` flow uses the existing
    // `_pickPipelines` Map.
    //
    //   _pickHoverPipelines: the stochastic dither alpha-test variant. For
    //     BLEND alphaMode, `fragmentPickHoverMain` replaces the `< 0.004`
    //     discard with IGN-dither-driven probabilistic survival. For OPAQUE
    //     and MASK it is identical to `_pickPipelines`.
    //
    //   _pickPrecisePass1Pipelines: the precise depth pre-pass. For BLEND,
    //     depth-write=true, depth-compare=less-equal, color-write=0. For
    //     OPAQUE and MASK it is identical to `_pickPipelines`, since no second
    //     pass is needed.
    //
    //   _pickPrecisePass2Pipelines: the precise colour pass, with a
    //     depth-equal test. BLEND only — OPAQUE and MASK never reach pass 2,
    //     because their precise pick is the same as the default.
    this._pickHoverPipelines = new Map();
    this._pickPrecisePass1Pipelines = new Map();
    this._pickPrecisePass2Pipelines = new Map();

    // The model scene-capture pipeline cache, keyed by
    // `(alphaMode, doubleSided, materialDefines, faceFormat)`. Entries are
    // built synchronously on first miss: the capture pass is debounced and the
    // env-cube sky fill rewrites the whole cube each refresh, so an
    // async-pending frame would read back as a permanently flat sky-only
    // reflection — the same rationale as the globe's
    // `resolveCapturePipelineEntrySync`. It is deliberately separate from
    // `_pipelines`, since a capture build must not touch the on-screen colour
    // pipeline cache or `_sceneFormatGeneration`, and `maybeUpdateForSceneFormat`
    // leaves it alone because its target is the env-cube face format rather
    // than the scene framebuffer format. It is populated lazily only while
    // capture is active, so a scene that never captures allocates nothing.
    this._capturePipelines = new Map();
    // The metadata-pick pipelines that produce `scene.pickMetadata` results,
    // keyed by `(alphaMode, doubleSided, materialDefines)` crossed with the
    // picked-property class hash, so re-picking a different property gets its
    // own pipeline and module. Populated lazily only during a metadata-pick
    // pass, so an app that never calls `pickMetadata` allocates nothing.
    this._pickMetadataPipelines = new Map();

    // Immutable placeholders and their camera and instance layouts are
    // device-generation resources, not model resources. The exact `GPUDevice`
    // identity together with the context resource generation forms the
    // ownership key; the pool retains them until the last model cache releases
    // that exact lease.
    const modelDeviceResources = acquireWebGPUModelDeviceResources(
      device,
      resourceGeneration,
    );
    this._modelDeviceResources = modelDeviceResources;
    this._cameraBGL = modelDeviceResources.cameraBGL;
    this._instanceBGL = modelDeviceResources.instanceBGL;
    // Effects BGL (group 3) — shared with globe + primitive via
    // `getEffectsBindGroupLayout` factory.
    try {
      this._effectsBGL = getEffectsBindGroupLayout(device);
    } catch (error) {
      try {
        releaseWebGPUModelDeviceResources(
          device,
          resourceGeneration,
          modelDeviceResources,
        );
      } catch {
        // Preserve the constructor failure. The shared lease detaches before
        // draining native owners, so a lost-device cleanup error is secondary.
      } finally {
        this._modelDeviceResources = null;
      }
      throw error;
    }

    // The KHR material bind-group-layout split: per-variant caches keyed by
    // `materialDefines: number`, a bitmask of `ShaderDefine` bits gating which
    // KHR bindings are present. A primitive's effective variant is the bitwise
    // OR of the gate defines for the KHR extensions its material flags
    // activate; that gating is currently all-or-nothing on
    // `MODEL_HAS_KHR_TEXTURES` rather than per-extension. Material layouts
    // depend only on the normalized mask and are device-shared. Full pipeline
    // layouts are also shared, but partitioned by the exact effects
    // bind-group-layout identity, because that owner generation can roll over
    // on the same `GPUDevice`. That shares the common case without ever
    // combining a current pipeline with a stale group-3 layout.
    //
    // The maps are populated lazily from `getOrCreateMaterialBGL` and
    // `getOrCreatePipelineLayout`, so a scene with only basic-variant models
    // never builds the full layout, and a scene with only full-variant models
    // never builds the basic layout. The pipelines themselves — colour, pick,
    // depth-write, velocity and classification — cache independently, keyed on
    // the same `materialDefines` plus alphaMode and doubleSided.
    this._materialBGLCache = modelDeviceResources.materialBGLCache;
    this._pipelineLayoutCache = getOrCreateWebGPUModelPipelineLayoutCache(
      modelDeviceResources,
      this._effectsBGL,
    );
    this._shaderModuleCache = new Map();

    // The per-metadata-class shader-module cache. The generated metadata WGSL
    // chunk (`MetadataWGSLPipelineStage.generateMetadataWGSL`) is
    // class-dependent, so two primitives whose metadata classes differ must not
    // share one compiled module. When `MODEL_HAS_METADATA` is set,
    // `_getOrCreateShaderModule` keys here by `${effectiveDefines}:${hash}`,
    // where the class hash is supplied by the renderer via `setMetadataWGSL`,
    // instead of the bitmask-only `_shaderModuleCache`. Non-metadata primitives
    // never touch this map, so their module hash and cache key are unchanged.
    this._metadataShaderModuleCache = new Map();
    // The generated chunk + its hash for the primitive whose pipeline is
    // currently being (re)built. The renderer sets these via `setMetadataWGSL`
    // immediately before each metadata `getPipeline*` call and clears them
    // (`clearMetadataWGSL`) for non-metadata primitives so a stale chunk can't
    // leak into a non-metadata module.
    this._metadataWGSL = "";
    this._metadataClassHash = 0;
    // The sticky per-primitive widened MAT3/MAT4 transport flag, under the same
    // set-before-every-`getPipeline*` contract as the chunk above. It drives
    // the `MODEL_METADATA_MAT_TRANSPORT` preprocess bit, the mode-2 slot-9
    // vertex layout, and the `:m34` pipeline-key suffix.
    this._metadataMatTransport = false;
    // The metadata-pick chunk — the display chunk plus the appended
    // `metadataPickingStage` for the currently-picked property — and its hash.
    // The renderer sets it via `setMetadataPickWGSL` immediately before
    // building the metadata-pick pipeline, and `_getOrCreateShaderModule`
    // consumes it when the `METADATA_PICKING_ENABLED` bit is set. It is
    // independent of `_metadataWGSL` so the display module and the pick module
    // of the same primitive don't clobber each other within one frame.
    this._metadataPickWGSL = "";
    this._metadataPickClassHash = 0;

    // The generated customShader chunk + its class hash for the primitive
    // whose pipeline is currently being (re)built. Set by
    // the renderer via `setCustomShaderWGSL` immediately before each customShader
    // `getPipeline*` call, cleared (`clearCustomShaderWGSL`) for non-customShader
    // primitives so a stale chunk can't leak. It is prepended at the same
    // injection point as the metadata chunk, and folded into the module cache
    // key when `MODEL_HAS_WGSL_CUSTOM_SHADER` or `_VERTEX` is set.
    this._customShaderWGSL = "";
    this._customShaderClassHash = 0;

    // The GPUPrimitiveTopology of the primitive whose pipeline is currently
    // being (re)built. Set by the renderer via
    // `setPrimitiveTopology` immediately before each `getPipeline*` call
    // (the same sticky-state pattern as the metadata and customShader chunks
    // above — `applyPrimitiveMetadataToPipelineCache` writes all three).
    // "triangle-list" is the default, so triangle primitives keep their cache
    // keys and pipeline descriptors unchanged.
    this._primitiveTopology = MODEL_TOPOLOGY_TRIANGLE_LIST;

    // Eagerly build the basic variant (materialDefines = 0). Most
    // scenes have at least one non-KHR primitive and the basic layout
    // doubles as a `materialBGL_basic` accessor for renderer code that
    // wants to peek at the layout without going through the variant
    // API.
    // Renderer-wide log depth — off until the renderer's first
    // `maybeUpdateForLogDepth()` call mirrors the live master switch.
    this._logDepthEnabled = false;
    // Pick-fleet log depth — off until the renderer's first
    // `maybeUpdateForPickLogDepth()` call mirrors the separate
    // `context._pickLogDepthWriteEnabled` master switch.
    this._pickLogDepthEnabled = false;
    // Per-model split-screen discard. Off until the renderer's first
    // `maybeUpdateForSplit()` call mirrors
    // `model.splitDirection !== SplitDirection.NONE`. This cache is per-Model,
    // so a per-model flag is the right granularity.
    this._splitEnabled = false;
    // Per-model `model.color` blend. Off until the renderer's first
    // `maybeUpdateForModelColor()` call mirrors
    // `defined(model.color)`. A per-Model flag, at the same granularity as
    // split.
    this._modelColorEnabled = false;
    // Per-model silhouette state. Off until the renderer's first
    // `maybeUpdateForSilhouette()` call mirrors the WebGL
    // `Model.hasSilhouette()` predicate. A per-Model flag, at the same
    // granularity as split and model colour.
    this._silhouetteEnabled = false;

    try {
      this._materialBGL_basic = this._getOrCreateMaterialBGL(0);
      this._pipelineLayout_basic = this._getOrCreatePipelineLayout(0);
      this._shaderModule_basic = this._getOrCreateShaderModule(0);

      // Eagerly build the full-KHR variant too — this is the historical
      // default before the split, and exposed via the `materialBGL`
      // getter for compatibility with callers that don't yet pass a
      // variant key.
      this._materialBGL = this._getOrCreateMaterialBGL(
        ShaderDefine.MODEL_HAS_KHR_TEXTURES,
      );
      this._pipelineLayout = this._getOrCreatePipelineLayout(
        ShaderDefine.MODEL_HAS_KHR_TEXTURES,
      );
      this._shaderModule = this._getOrCreateShaderModule(
        ShaderDefine.MODEL_HAS_KHR_TEXTURES,
      );
    } catch (error) {
      try {
        releaseWebGPUModelDeviceResources(
          device,
          resourceGeneration,
          modelDeviceResources,
        );
      } catch {
        // Preserve the shader/layout construction failure; old-native cleanup
        // has already detached the generation-partitioned shared lease.
      } finally {
        this._modelDeviceResources = null;
      }
      throw error;
    }

    // All immutable fallback textures, views, samplers and buffers are aliases
    // into the exact-device pool acquired above. Model-specific pipelines and
    // mutable material and camera data remain privately owned.
    this._defaultWhiteTexture = modelDeviceResources.defaultWhiteTexture;
    this._defaultWhiteTextureView =
      modelDeviceResources.defaultWhiteTextureView;
    this._defaultNormalTexture = modelDeviceResources.defaultNormalTexture;
    this._defaultNormalTextureView =
      modelDeviceResources.defaultNormalTextureView;
    this._defaultBlackTexture = modelDeviceResources.defaultBlackTexture;
    this._defaultBlackTextureView =
      modelDeviceResources.defaultBlackTextureView;
    this._defaultSampler = modelDeviceResources.defaultSampler;
    this._defaultIBLCubemap = modelDeviceResources.defaultIBLCubemap;
    this._defaultIBLCubemapView = modelDeviceResources.defaultIBLCubemapView;
    this._defaultIBLSampler = modelDeviceResources.defaultIBLSampler;
    this._defaultSHBuffer = modelDeviceResources.defaultSHBuffer;
    this._defaultBrdfLut = modelDeviceResources.defaultBrdfLut;
    this._defaultBrdfLutView = modelDeviceResources.defaultBrdfLutView;
    this._defaultBrdfLutSampler = modelDeviceResources.defaultBrdfLutSampler;
    this._defaultPropertyTexture = modelDeviceResources.defaultPropertyTexture;
    this._defaultPropertyTextureView =
      modelDeviceResources.defaultPropertyTextureView;
    this._propertyTextureSampler = modelDeviceResources.propertyTextureSampler;
    this._samplerCache = modelDeviceResources.samplerCache;

    this._defaultNormalBuffer = modelDeviceResources.defaultNormalBuffer;
    this._defaultTangentBuffer = modelDeviceResources.defaultTangentBuffer;
    this._defaultUVBuffer = modelDeviceResources.defaultUVBuffer;
    this._defaultColorBuffer = modelDeviceResources.defaultColorBuffer;
    this._defaultJointsBuffer = modelDeviceResources.defaultJointsBuffer;
    this._defaultWeightsBuffer = modelDeviceResources.defaultWeightsBuffer;
    this._defaultFeatureIdBuffer = modelDeviceResources.defaultFeatureIdBuffer;
    this._defaultJointBuffer = modelDeviceResources.defaultJointBuffer;
    this._defaultMorphDeltaBuffer =
      modelDeviceResources.defaultMorphDeltaBuffer;
    this._defaultMorphWeightBuffer =
      modelDeviceResources.defaultMorphWeightBuffer;
    this._defaultInstancingBuffer =
      modelDeviceResources.defaultInstancingBuffer;
    this._defaultInstanceBG = modelDeviceResources.defaultInstanceBG;
    this._defaultFeatureUniformBuffer =
      modelDeviceResources.defaultFeatureUniformBuffer;
    // Feature ID resources live in the merged group 1, at bindings 26 to 32.
    // The default placeholder entries are exposed as a function so callers can
    // splice them into a merged group-1 bind group's `entries[]` array. There
    // is no standalone feature-ID bind group; the renderer always builds the
    // merged group 1.
    this._defaultFeatureIdEntries = () => [
      { binding: 26, resource: this._defaultWhiteTextureView },
      { binding: 27, resource: this._defaultSampler },
      { binding: 28, resource: this._defaultWhiteTextureView },
      { binding: 29, resource: this._defaultSampler },
      {
        binding: 30,
        resource: { buffer: this._defaultFeatureUniformBuffer },
      },
      { binding: 31, resource: this._defaultWhiteTextureView },
      { binding: 32, resource: this._defaultSampler },
    ];
  }

  /**
   * Normalizes a caller-supplied `materialDefines` value down to just the
   * model-material gating bits this cache understands. This defends against
   * callers passing other `ShaderDefine` bits, such as a
   * primitive-pipeline-level `SPLIT_ENABLED` or `GEODETIC_NORMAL`, that would
   * inflate the cache key without affecting the layout.
   *
   * @param {number} materialDefines
   * @returns {number}
   * @private
   */
  _normalizeMaterialDefines(materialDefines: number) {
    return ((materialDefines | 0) & MATERIAL_DEFINE_MASK) >>> 0;
  }

  /**
   * A lazy per-variant material bind-group-layout builder, keyed by the
   * normalized `materialDefines` mask so each unique combination of
   * KHR-extension gates produces exactly one layout per device.
   *
   * Callers in the renderer and in bind-group construction should use
   * `getOrCreateMaterialBGL` and `getOrCreatePipelineLayout` rather than the
   * `materialBGL` and `pipelineLayout` getters, which are retained for
   * backward compatibility and delegate through the per-variant cache.
   *
   * @param {number} materialDefines
   * @returns {GPUBindGroupLayout}
   * @private
   */
  _getOrCreateMaterialBGL(materialDefines: number) {
    const key = this._normalizeMaterialDefines(materialDefines);
    let layout = this._materialBGLCache.get(key);
    if (layout) {
      return layout;
    }
    layout = buildMaterialBGL(this._device, key);
    this._materialBGLCache.set(key, layout);
    return layout;
  }

  /**
   * A lazy per-variant pipeline-layout builder. It composes the
   * (camera, materialBGL[variant], instance, effects) tuple into a
   * `GPUPipelineLayout` and caches by `materialDefines`.
   *
   * @param {number} materialDefines
   * @returns {GPUPipelineLayout}
   * @private
   */
  _getOrCreatePipelineLayout(materialDefines: number) {
    const key = this._normalizeMaterialDefines(materialDefines);
    let layout = this._pipelineLayoutCache.get(key);
    if (layout) {
      return layout;
    }
    const variantHex = `0x${key.toString(16)}`;
    layout = this._device.createPipelineLayout({
      label: `Model PBR PipelineLayout [defines=${variantHex}]`,
      bindGroupLayouts: [
        this._cameraBGL, // group 0
        this._getOrCreateMaterialBGL(key), // group 1 (per-variant)
        this._instanceBGL, // group 2
        this._effectsBGL, // group 3
      ],
    });
    this._pipelineLayoutCache.set(key, layout);
    return layout;
  }

  /**
   * The colour-shader composition — effective defines, generated chunks, full
   * source and cache keys — factored out so that both the module build and
   * `getOITColorConfig`, the OIT accumulation variant, derive a byte-identical
   * `fullSource` and `effectiveDefines` for a given `materialDefines` and
   * per-cache render-mode state. It is pure: no module creation, no cache
   * mutation. `_getOrCreateShaderModule` still short-circuits on a module-cache
   * hit, whereas this composes unconditionally, a negligible string cost on the
   * rare pipeline-miss path.
   * @private
   */
  _composeColorSource(materialDefines: number, pickLogOverride?: boolean) {
    const key = this._normalizeMaterialDefines(materialDefines);
    // Renderer-wide log depth: the module forks on the LOG_DEPTH bit, while the
    // bind-group and pipeline layouts do not, since their bindings don't
    // change. `_logDepthEnabled` mirrors `isWebGPULogDepthActive()` via
    // `maybeUpdateForLogDepth()` each frame.
    //
    // CAPTURE_MODE is a render-mode bit like LOG_DEPTH, deliberately outside
    // `MATERIAL_DEFINE_MASK`, so `_normalizeMaterialDefines` above strips it.
    // It is preserved from the raw argument here so the env scene-capture
    // single-target `FragOutput` variant, which drops
    // `@location(1) normalRoughness`, actually compiles; otherwise the capture
    // pipeline gets the two-target MRT module and `createCapturePipeline`'s
    // single colour target fails WebGPU validation. On-screen callers never set
    // CAPTURE_MODE, so their module hash is unaffected.
    const captureBit = (materialDefines & ShaderDefine.CAPTURE_MODE) >>> 0;
    // METADATA_PICKING_ENABLED is likewise a render-mode bit, like CAPTURE_MODE
    // and LOG_DEPTH, deliberately outside `MATERIAL_DEFINE_MASK`, so
    // `_normalizeMaterialDefines` above strips it. It is preserved from the raw
    // argument so the metadata-pick pipeline gets a module that compiles
    // `fragmentPickMetadataMain` together with the generated
    // `metadataPickingStage`. On-screen, display and regular-pick callers never
    // set it, so their module hash is unaffected.
    const metadataPickBit =
      (materialDefines & ShaderDefine.METADATA_PICKING_ENABLED) >>> 0;
    // MODEL_SPLIT_ENABLED is a render-mode bit like LOG_DEPTH: a per-cache
    // flag with no bind-group or layout change. `_splitEnabled` mirrors
    // `model.splitDirection !== NONE` via `maybeUpdateForSplit()`.
    const splitBit = this._splitEnabled ? ShaderDefine.MODEL_SPLIT_ENABLED : 0;
    // MODEL_HAS_COLOR is a render-mode bit like MODEL_SPLIT_ENABLED: a
    // per-cache flag with no bind-group or layout change. `_modelColorEnabled`
    // mirrors `defined(model.color)` via `maybeUpdateForModelColor()`.
    const modelColorBit = this._modelColorEnabled
      ? ShaderDefine.MODEL_HAS_COLOR
      : 0;
    // MODEL_SILHOUETTE is a render-mode bit like MODEL_HAS_COLOR: a per-cache
    // flag with no bind-group or layout change. `_silhouetteEnabled` mirrors
    // the WebGL `Model.hasSilhouette()` predicate via
    // `maybeUpdateForSilhouette()`.
    const silhouetteBit = this._silhouetteEnabled
      ? ShaderDefine.MODEL_SILHOUETTE
      : 0;
    // The widened MAT3/MAT4 attribute transport is sticky per-primitive state,
    // like the topology and metadata chunks, rather than a `materialDefines`
    // bit: bit 30 would overflow `computeKey`'s `md << 3` pipeline-key packing.
    // It is gated on MODEL_HAS_METADATA so the bit can never leak into a
    // texture-only or table-only module, whose call sites use the
    // four-argument `initializeMetadata` signature.
    const metadataMatBit =
      this._metadataMatTransport === true &&
      (key & ShaderDefine.MODEL_HAS_METADATA) !== 0
        ? ShaderDefine.MODEL_METADATA_MAT_TRANSPORT
        : 0;
    // A pick caller passes `pickLogOverride` so its module's LOG_DEPTH bit
    // follows the separate pick-fleet switch, decoupled from the scene
    // `_logDepthEnabled`. Nullish coalescing rather than `||` is required here:
    // an explicit `false`, meaning pick off while the scene is on, has to clear
    // the bit, while `undefined` from every non-pick caller falls through to
    // the scene switch. Because this bit is part of `effectiveDefines`, the
    // per-cache `moduleKey` and the device Tier-1 cache key already distinguish
    // the pick-off variant from the scene-on colour module — distinct modules
    // when scene-on meets pick-off, deduped when both agree.
    const logDepthActiveForModule = pickLogOverride ?? this._logDepthEnabled;
    const effectiveDefines =
      (key |
        captureBit |
        metadataPickBit |
        splitBit |
        modelColorBit |
        silhouetteBit |
        metadataMatBit |
        (logDepthActiveForModule ? ShaderDefine.LOG_DEPTH : 0)) >>>
      0;
    // The generated metadata chunk is class-dependent, so when
    // MODEL_HAS_METADATA, for property attributes, or
    // MODEL_HAS_PROPERTY_TEXTURES is set, the module varies by
    // `_metadataClassHash` — a fingerprint of the generated WGSL, which folds
    // in the property-texture binding numbers too — in addition to
    // `effectiveDefines`. The per-cache map, and the device-level Tier-1 cache
    // below, are keyed by a string composite only in that case; non-metadata
    // modules keep the numeric `effectiveDefines` key, so plain glTF keeps the
    // same module hash and cache key. The renderer sets `_metadataWGSL` and
    // `_metadataClassHash` immediately before the metadata `getPipeline*` call
    // and clears them for non-metadata primitives.
    const hasMetadata =
      (effectiveDefines &
        (ShaderDefine.MODEL_HAS_METADATA |
          ShaderDefine.MODEL_HAS_PROPERTY_TEXTURES |
          ShaderDefine.MODEL_HAS_PROPERTY_TABLES)) !==
      0;
    // When the metadata-pick bit is set, the prepended chunk is the pick chunk
    // — the display chunk plus the appended `metadataPickingStage` — and the
    // class hash folds in the picked property, so the pick module is cached
    // distinctly from the display module and separately per picked property.
    // Otherwise the display chunk and its class hash apply.
    const isMetadataPick = metadataPickBit !== 0 && hasMetadata;
    const metadataClassHash = !hasMetadata
      ? 0
      : isMetadataPick
        ? this._metadataPickClassHash >>> 0
        : this._metadataClassHash >>> 0;
    // The generated customShader chunk is model-dependent, carrying uniforms
    // and the inlined user body, so when
    // MODEL_HAS_WGSL_CUSTOM_SHADER for the fragment stage, or its `_VERTEX`
    // counterpart, is set, the module varies by `_customShaderClassHash` too.
    // Non-customShader modules keep `customShaderClassHash === 0`, so their key
    // is unchanged.
    const hasCustomShader =
      (effectiveDefines &
        (ShaderDefine.MODEL_HAS_WGSL_CUSTOM_SHADER |
          ShaderDefine.MODEL_HAS_WGSL_CUSTOM_VERTEX)) !==
      0;
    const customShaderClassHash = !hasCustomShader
      ? 0
      : this._customShaderClassHash >>> 0;
    const moduleKey =
      metadataClassHash === 0 && customShaderClassHash === 0
        ? effectiveDefines
        : `${effectiveDefines}#${metadataClassHash}#${customShaderClassHash}`;
    const variantHex = `0x${effectiveDefines.toString(16)}`;
    // Prepend the ClusteredLighting chunk so the Model PBR shader has
    // `@group(3)` bindings 18 to 22 declared and the `evalClusteredLights()`
    // function defined. The chunk declares the bindings unconditionally; the
    // effects bind group, which covers slots 18 to 22, supplies either
    // placeholder buffers or the dispatcher's live buffers, and the fragment
    // chunk gates its evaluation on `clusterParams.activeLightCount.x`.
    const clChunk = substituteClusteredLightingGroup(ClusteredLightingChunk, 3);
    // The metadata WGSL injection seam. `MetadataWGSLPipelineStage` stashes the
    // generated chunk — the real `struct Metadata`, `initializeMetadata` and
    // `metadataDebugScalar`, named after the real metadata class with offset
    // and scale baked in — on the cache via `setMetadataWGSL`, and it is
    // prepended here at the single injection point, following the same fork
    // pattern as `clChunk` and CAPTURE_MODE. `ModelPBRComplete.wgsl` therefore
    // carries only the `//>>ifdef MODEL_HAS_METADATA` call site, not a struct
    // declaration of its own.
    //   - For a metadata primitive, `metadataChunk` is the generated string, so
    //     `fullSource` declares the real struct and the gated call site uses it.
    //   - For a non-metadata primitive, `_metadataWGSL` is "" because the
    //     renderer clears it before the call, and the bit is clear, so the
    //     prepend is empty and the ifdef call site is stripped, leaving
    //     `fullSource` character-for-character identical to the plain path.
    // The class hash (`metadataClassHash`) is passed as the device-level
    // cache's `keySalt` only when the bit is set, so two metadata classes
    // sharing `(sourceId, defines)` get distinct compiled modules rather than
    // aliasing; for non-metadata callers `keySalt === 0`, leaving the device
    // cache key unchanged.
    const metadataChunk = !hasMetadata
      ? ""
      : isMetadataPick
        ? (this._metadataPickWGSL ?? this._metadataWGSL ?? "")
        : (this._metadataWGSL ?? "");
    // Prepend the generated customShader chunk at the same injection point,
    // after the metadata chunk. It is empty, and the
    // gated call sites are stripped, for non-customShader models, leaving their
    // source unchanged.
    const customShaderChunk = !hasCustomShader
      ? ""
      : (this._customShaderWGSL ?? "");
    // Prepend the inflate and colour helper chunk at
    // the same injection point when the bit is active. It is empty, and the
    // gated call sites are stripped, for non-silhouette models, leaving their
    // source unchanged.
    const silhouetteChunk =
      silhouetteBit !== 0 ? `${ModelSilhouetteStageWGSL}\n` : "";
    const fullSource = `${clChunk}\n${silhouetteChunk}${metadataChunk}${customShaderChunk}${ModelPBRCompleteWGSL}`;
    // The device-level Tier-1 cache keys by (sourceId, defines, keySalt). Both
    // the metadata and customShader class hashes fold into one salt, so two
    // models sharing (sourceId, defines) but differing in either generated
    // chunk get distinct compiled modules. The salt is zero on the plain path,
    // leaving the device key unchanged.
    const keySalt =
      customShaderClassHash === 0
        ? metadataClassHash
        : (metadataClassHash ^ customShaderClassHash) >>> 0;
    return {
      fullSource,
      effectiveDefines,
      moduleKey,
      keySalt,
      variantHex,
      metadataClassHash,
      customShaderClassHash,
    };
  }

  /**
   * A lazy per-variant shader-module fetcher. It routes through the per-device
   * `WebGPUShaderModuleCache` so two `Model` instances with the same
   * `materialDefines` share one compiled `GPUShaderModule`. The preprocessor
   * strips the WGSL declarations and sampling sites whose gate define isn't set
   * in `materialDefines`, so the compiled binary itself differs per variant.
   *
   * @param {number} materialDefines
   * @param {boolean} [pickLogOverride] When supplied, the LOG_DEPTH module bit
   *   follows this value instead of the scene `_logDepthEnabled`. The pick
   *   pipelines pass `this._pickLogDepthEnabled` so their module's log state is
   *   gated by the separate pick-fleet switch. It is omitted by every colour,
   *   velocity, classification, capture and silhouette caller, leaving the
   *   LOG_DEPTH bit following `_logDepthEnabled`.
   * @returns {GPUShaderModule}
   * @private
   */
  _getOrCreateShaderModule(materialDefines: number, pickLogOverride?: boolean) {
    //>>includeStart('debug', pragmas.debug);
    // A test hook: when `globalThis.CesiumWebGPUForcePipelineError` is set,
    // return a deliberately invalid module — no entry points, garbage WGSL — so
    // the downstream `createRenderPipeline` fails validation and the magenta
    // error pipeline can be verified. Called inside `getPipeline`'s error scope.
    if (
      (globalThis as { CesiumWebGPUForcePipelineError?: boolean })
        .CesiumWebGPUForcePipelineError === true
    ) {
      return this._device.createShaderModule({
        label: "Model PBR FORCED-ERROR (deliberate probe path)",
        code: "garbage_token_not_valid_wgsl",
      });
    }
    //>>includeEnd('debug');
    const composed = this._composeColorSource(materialDefines, pickLogOverride);
    let module = this._shaderModuleCache.get(composed.moduleKey);
    if (module) {
      return module;
    }
    // The Tier-1 cache retains the complete Uint32 `effectiveDefines`, so
    // render-mode bits 26-30 require no salt. `keySalt` now has one job only:
    // fingerprint the dynamically generated metadata/custom-shader source.
    module = getModelShaderModuleCache(this._device).getOrCreate(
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
      }]`,
      composed.keySalt,
    );
    this._shaderModuleCache.set(composed.moduleKey, module);
    return module;
  }

  /**
   * Builds the OIT accumulation variant inputs for a translucent model colour
   * or twin command: the non-LOG_DEPTH preprocessed colour source
   * (`_shaderCode`), plus a `_pipelineConfig` that reuses the base colour
   * pipeline's shared layout, vertex layout and primitive and depth state, kept
   * single-sample to match the single-sample OIT accumulation targets. The
   * renderer attaches these to a `Pass.TRANSLUCENT` model command so
   * `executeTranslucentPass` can build the MRT accumulation pipeline. They are
   * read only while the WebGPU MRT OIT containment flag is on, so a scene with
   * the flag off is unaffected. The model fragment stage returns a `FragOutput`
   * struct carrying `@location(0) color`, which the `injectOITOutput` struct
   * branch handles. Returns null defensively when the composed source is empty,
   * as it is for the forced-error test hook.
   */
  getOITColorConfig(
    alphaMode: number,
    doubleSided: boolean,
    materialDefines: number,
  ): { shaderCode: string; pipelineConfig: WebGPUPipelineConfig } | null {
    const md = this._normalizeMaterialDefines(materialDefines);
    const composed = this._composeColorSource(materialDefines);
    if (!composed.fullSource) {
      return null;
    }
    // OIT runs in a depth-read-only pass; strip LOG_DEPTH so the FragOutput's
    // `@builtin(frag_depth)` member is gone (leaving the plain @location(0)/(1)
    // struct the injector's struct branch transforms).
    const shaderCode = preprocessShaderSource(
      composed.fullSource,
      (composed.effectiveDefines & ~ShaderDefine.LOG_DEPTH) >>> 0,
    );
    const hasTexCoord1 = (md & ShaderDefine.MODEL_HAS_TEXCOORD_1) !== 0;
    const hasFeatureId0 = (md & ShaderDefine.MODEL_HAS_FEATURE_ID_0) !== 0;
    const metadataSlotMode = this._metadataSlotMode(md);
    // Reuse the EXACT color-pipeline descriptor so the OIT variant's layout +
    // vertex layout + primitive/depth match the base pipeline the command's
    // bind groups + vertex buffers were built against. The shaderModule arg is
    // discarded here (createOITPipeline compiles its own module from shaderCode).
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
      this._primitiveTopology,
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

  /**
   * Sets the generated metadata WGSL chunk and its class hash for the next
   * `getPipeline*` call. The renderer calls this immediately before
   * (re)building a metadata primitive's pipelines so
   * `_getOrCreateShaderModule` prepends the right chunk and keys the module by
   * the right class. It is idempotent, and the chunk is consumed by every
   * variant — colour, pick, depth-write, velocity and classification — built
   * for that primitive in the same pass.
   *
   * @param {string} wgsl the generated metadata chunk
   * @param {number} classHash a stable fingerprint of the generated chunk
   * @param {boolean} [matTransport=false] True when the chunk was generated
   *   with the widened four-vec4 MAT3/MAT4 transport, the codegen's
   *   `matTransport` result. It drives the `MODEL_METADATA_MAT_TRANSPORT`
   *   preprocess bit, the widened slot-9 vertex layout (mode 2), and the `:m34`
   *   pipeline-key suffix.
   * @private
   */
  setMetadataWGSL(wgsl: string, classHash: number, matTransport?: boolean) {
    this._metadataWGSL = wgsl ?? "";
    this._metadataClassHash = (classHash | 0) >>> 0;
    this._metadataMatTransport = matTransport === true;
  }

  /**
   * Clears the generated metadata WGSL so a subsequent non-metadata primitive
   * sharing this per-Model cache can't inherit a stale chunk. The
   * MODEL_HAS_METADATA bit already gates whether the chunk is prepended at all,
   * so this is belt-and-braces, but it also keeps `_metadataClassHash` from
   * leaking into a metadata primitive of a different class that failed to set
   * it. It resets to the plain non-metadata defaults.
   *
   * @private
   */
  clearMetadataWGSL() {
    this._metadataWGSL = "";
    this._metadataClassHash = 0;
    this._metadataMatTransport = false;
  }

  /**
   * The slot-9 metadata vertex-layout mode for a normalized `materialDefines`
   * mask: 0 for no metadata slot, 1 for a single float32x4 at location 9, and 2
   * for the widened MAT3/MAT4 transport with stride 64 across locations 9 to
   * 12. Mode 2 engages only when the sticky per-primitive
   * `metadataMatTransport` state, set via {@link setMetadataWGSL}, is true and
   * the mask carries MODEL_HAS_METADATA. That mirrors the module-side
   * `metadataMatBit` gate exactly, so the layout and the compiled module always
   * agree.
   *
   * @param {number} md normalized materialDefines
   * @returns {number} 0 | 1 | 2
   * @private
   */
  _metadataSlotMode(md: number) {
    if ((md & ShaderDefine.MODEL_HAS_METADATA) === 0) {
      return 0;
    }
    return this._metadataMatTransport === true ? 2 : 1;
  }

  /**
   * Discriminates a pipeline-map key by everything beyond the material identity
   * that changes the compiled module: the widened MAT3/MAT4 metadata transport,
   * whose vertex layout and module differ from plain metadata at the same
   * `(alphaMode, doubleSided, materialDefines)` identity, and the generated
   * metadata and customShader chunks, which are emitted per class and so make
   * two primitives of one model compile differently at an identical material
   * identity.
   *
   * Every pipeline map in this cache keys through here, so the fold is applied
   * once for all of them. It is byte-identical for a primitive with neither a
   * metadata class nor a customShader.
   *
   * @param {number|string} key base pipeline cache key
   * @param {number} md normalized materialDefines
   * @returns {number|string}
   * @private
   */
  _metadataVariantKey(key: number | string, md: number): number | string {
    return buildModelMetadataVariantKey(
      key,
      md,
      this._metadataSlotMode(md),
      this._metadataClassHash,
      this._customShaderClassHash,
    );
  }

  /**
   * Sets the generated metadata-pick chunk and its property-folded hash for the
   * next metadata-pick `getPickMetadataPipeline` call. The chunk is the display
   * chunk plus the appended `fn metadataPickingStage(metadata) -> vec4<f32>`
   * for the currently-picked property, built by
   * `MetadataWGSLPipelineStage.generateMetadataPickWGSL`.
   *
   * @param {string} wgsl the generated metadata-pick chunk
   * @param {number} classHash a stable fingerprint folding in the picked property
   * @private
   */
  setMetadataPickWGSL(wgsl: string, classHash: number) {
    this._metadataPickWGSL = wgsl ?? "";
    this._metadataPickClassHash = (classHash | 0) >>> 0;
  }

  /**
   * Clears the generated metadata-pick chunk so a later non-pick build can't
   * inherit a stale chunk. The METADATA_PICKING_ENABLED bit already gates
   * whether the pick chunk is consumed at all, so this is belt-and-braces.
   *
   * @private
   */
  clearMetadataPickWGSL() {
    this._metadataPickWGSL = "";
    this._metadataPickClassHash = 0;
  }

  /**
   * Sets the generated customShader WGSL chunk and its class hash for the
   * next `getPipeline*` call. The renderer calls this
   * immediately before (re)building a customShader model's pipelines so
   * `_getOrCreateShaderModule` prepends the right chunk and keys the module by
   * the right customShader class.
   *
   * @param {string} wgsl the generated customShader chunk
   * @param {number} classHash a stable fingerprint of the generated chunk
   * @private
   */
  setCustomShaderWGSL(wgsl: string, classHash: number) {
    this._customShaderWGSL = wgsl ?? "";
    this._customShaderClassHash = (classHash | 0) >>> 0;
  }

  /**
   * Clears the generated customShader WGSL so a
   * subsequent non-customShader primitive sharing this per-Model cache can't
   * inherit a stale chunk. The MODEL_HAS_WGSL_CUSTOM_SHADER bit already gates
   * whether the chunk is prepended at all, so this is belt-and-braces.
   *
   * @private
   */
  clearCustomShaderWGSL() {
    this._customShaderWGSL = "";
    this._customShaderClassHash = 0;
  }

  /**
   * Sets the realized topology axis for the primitive whose
   * pipeline is about to be (re)built. It follows the same sticky-state
   * contract as `setMetadataWGSL` and `setCustomShaderWGSL`: the renderer
   * writes it immediately before each primitive's `getPipeline*` calls, via
   * `applyPrimitiveMetadataToPipelineCache`, and anything that is not a
   * recognized topology, or is a strip missing its index format, resets to the
   * `triangle-list` default so stale state can never leak into a triangle
   * primitive.
   *
   * Both fields are decided a single time during preparation, by
   * `realizeModelPrimitiveTopology`; this setter only replays that decision.
   * It does not decide anything itself, which is why the strip index format is
   * a required companion rather than something this method could infer.
   *
   * @param {string} topology GPUPrimitiveTopology
   * @param {string} [stripIndexFormat] GPUIndexFormat — required for
   *   `line-strip` and `triangle-strip`, forbidden otherwise.
   */
  setPrimitiveTopology(topology: string, stripIndexFormat?: string) {
    this._primitiveTopology = modelTopologyRealizationFrom(
      topology,
      stripIndexFormat,
    );
  }

  /**
   * Public accessor for the per-variant materialBGL. Renderer call
   * sites should pass the primitive's normalized `materialDefines`
   * (computed from its material flags). The eagerly-built basic
   * (`materialDefines = 0`) and full (`materialDefines =
   * MODEL_HAS_KHR_TEXTURES`) variants are returned without an
   * additional Map lookup; arbitrary subsets are built on demand.
   *
   * @param {number} materialDefines
   * @returns {GPUBindGroupLayout}
   */
  getOrCreateMaterialBGL(materialDefines: number) {
    return this._getOrCreateMaterialBGL(materialDefines);
  }

  /**
   * Public accessor for the per-variant pipeline layout. See
   * {@link WebGPUModelPipelineCache#getOrCreateMaterialBGL}.
   *
   * @param {number} materialDefines
   * @returns {GPUPipelineLayout}
   */
  getOrCreatePipelineLayout(materialDefines: number) {
    return this._getOrCreatePipelineLayout(materialDefines);
  }

  declare maybeUpdateForLogDepth: typeof updateModelLogDepth;

  declare maybeUpdateForPickLogDepth: typeof updateModelPickLogDepth;

  declare maybeUpdateForSplit: typeof updateModelSplit;

  declare maybeUpdateForModelColor: typeof updateModelColorFlag;

  declare maybeUpdateForSilhouette: typeof updateModelSilhouette;

  declare maybeUpdateForSceneFormat: typeof updateModelSceneFormat;

  /**
   * Gets or creates a pipeline for the given material configuration.
   * @param {number} alphaMode - 0=OPAQUE, 1=MASK, 2=BLEND
   * @param {boolean} doubleSided
   * @param {number} [materialDefines=0] A bitmask of `ShaderDefine` bits
   *   gating which KHR bindings the variant uses. `0` builds the basic variant,
   *   with no KHR textures, which fits the WebGPU spec floor;
   *   `MODEL_HAS_KHR_TEXTURES` builds the full variant with all KHR bindings
   *   present. Per-extension subsets build a minimal layout on demand. The
   *   renderer computes this from the primitive's material flags.
   * @returns {GPURenderPipeline | null} the pipeline, or `null` when a central
   *   cache is present and the variant is still compiling asynchronously. Under
   *   that ready-gate the caller skips the draw for the cooking frame and the
   *   per-frame refetch guard re-polls, so the draw appears within one frame of
   *   the compile landing. Returns non-null synchronously on a cache hit or on
   *   the no-central-cache fallback path.
   */
  getPipeline(
    alphaMode: number,
    doubleSided: boolean,
    materialDefines: number,
  ): GPURenderPipeline | null {
    const md = this._normalizeMaterialDefines(materialDefines);
    // Snapshot the sticky topology at entry so the async
    // callback below can't read a later primitive's value.
    const topology = this._primitiveTopology;
    const key = this._metadataVariantKey(
      topologyVariantKey(computeKey(alphaMode, doubleSided, md), topology),
      md,
    );
    const cached = this._pipelines.get(key);
    if (cached) {
      return cached;
    }

    // The local promise already owns descriptor construction and the
    // central-cache lookup for this exact variant. Rebuilding the descriptor
    // and re-polling `getPipelineSync` while that promise is unresolved cannot
    // produce a different result; it only inflates CPU work and central miss
    // counters once per model per frame. The promise completion handlers below
    // still remove the key and publish either the resolved pipeline or the
    // generation-correct error fallback, so a later call resumes normally.
    if (this._pendingColorPipelines.has(key)) {
      return null;
    }

    const hasTexCoord1 = (md & ShaderDefine.MODEL_HAS_TEXCOORD_1) !== 0;
    const hasFeatureId0 = (md & ShaderDefine.MODEL_HAS_FEATURE_ID_0) !== 0;
    // The metadata vertex slot 9 variant; mode 2 is the widened MAT3/MAT4
    // transport.
    const metadataSlotMode = this._metadataSlotMode(md);
    // One shared descriptor serves both the async and sync paths, so a
    // cooking-frame async compile and the fallback build produce identical
    // pipelines. The pick, velocity, classification, capture, silhouette and
    // depth-write variants keep their own synchronous builders as a
    // must-render hatch.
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
    );

    const central = this._centralPipelineCache;
    if (central) {
      // Resolve the on-screen colour pipeline through the central
      // `createRenderPipelineAsync` path, exactly as the globe's
      // `resolveGlobePipelineEntry` does. `name` carries the full variant key
      // so the central cache dedupes per
      // (alphaMode, doubleSided, materialDefines, topology, metadataSlot,
      // generated-chunk class), and
      // the format, sampleCount and vertex-layout fields feed the central key
      // too, so a scene-format change materializes a distinct entry rather than
      // colliding.
      const centralDesc: WebGPURenderPipelineDescriptor = {
        // The `ld=` segment names the log-depth axis in the key. `raw.label`
        // encodes only (alphaMode, doubleSided, forceDepthWrite), and `key`
        // only (alphaMode, doubleSided, materialDefines, topology, :m34, and
        // the generated metadata/customShader class hashes where those chunks
        // apply), so neither carries the LOG_DEPTH bit: it is folded into the
        // module via `effectiveDefines` from `this._logDepthEnabled`, not into
        // `md`. Separation of the two variants is guaranteed structurally,
        // because the central key folds `vertex.module` and `fragment.module`
        // identity and `maybeUpdateForLogDepth` wipes `_pipelines` on a flip;
        // the marker is what keeps the two rows tellable apart when a key is
        // read back. This is the only descriptor in this file that routes
        // through the central cache; every other model pipeline uses the direct
        // `createRenderPipeline` hatch.
        name: `${raw.label}|${key}|ld=${this._logDepthEnabled === true ? 1 : 0}`,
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
      if (!this._pendingColorPipelines.has(key)) {
        // Capture the scene-format generation so a resolution that lands after
        // a runtime HDR, log-depth or format toggle — which cleared
        // `_pipelines` and bumped the generation — is dropped instead of
        // writing a stale-format pipeline back into the cache.
        const kickGeneration = this._sceneFormatGeneration;
        const kickLifecycleEpoch = this._lifecycleEpoch;
        const pendingPipeline = central.getPipeline(centralDesc);
        this._pendingColorPipelines.set(key, pendingPipeline);
        pendingPipeline
          .then((p) => {
            // Cache invalidation clears ownership, and a later request may
            // already own the same key. An older completion must neither
            // delete that replacement nor publish its stale descriptor.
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
          .catch(() => {
            // The magenta fallback contract, in its async form. The
            // synchronous path needs an error scope because
            // `createRenderPipeline` returns an invalid pipeline silently,
            // whereas `createRenderPipelineAsync` rejects on a validation
            // failure, so the swap lives in `.catch` instead. It still swaps to
            // the flat-magenta fallback and bumps `_errorSwapGeneration` so the
            // renderer's `errorSwapped` refetch reaches the built command.
            // `_getOrCreateErrorPipeline` bakes the current format, so the
            // generation is guarded here too.
            if (this._pendingColorPipelines.get(key) !== pendingPipeline) {
              return;
            }
            this._pendingColorPipelines.delete(key);
            if (
              this._sceneFormatGeneration === kickGeneration &&
              this._lifecycleEpoch === kickLifecycleEpoch
            ) {
              console.error(
                `[CesiumJS:webgpu] Model PBR pipeline creation failed (async); substituting flat-magenta error pipeline`,
              );
              this._pipelines.set(
                key,
                this._getOrCreateErrorPipeline(md, topology),
              );
              this._errorSwapGeneration++;
            }
          });
      }
      // Ready-gate: null tells the renderer to skip this primitive's draw for
      // the cooking frame (never bind a null pipeline). Steady state is a hit.
      return null;
    }

    // Fallback with no central cache: a synchronous build, including the
    // error-scope magenta swap.
    const validationEpoch = this._lifecycleEpoch;
    this._device.pushErrorScope("validation");
    const built = this._device.createRenderPipeline(raw);
    this._device.popErrorScope().then((error) => {
      if (error && this._lifecycleEpoch === validationEpoch) {
        console.error(
          `[CesiumJS:webgpu] Model PBR pipeline creation failed (${error.message}); substituting flat-magenta error pipeline`,
        );
        this._pipelines.set(key, this._getOrCreateErrorPipeline(md, topology));
        // Signal model primitives (which cache the pipeline reference) to
        // re-fetch so the magenta fallback reaches the already-built command.
        this._errorSwapGeneration++;
      }
    });
    this._pipelines.set(key, built);
    return built;
  }

  /**
   * Builds, and caches per layout-variant `md`, a flat-magenta fallback
   * pipeline that is a drop-in for a failed colour pipeline. It reuses the
   * variant's pipeline layout, so the command's bound bind groups stay valid —
   * the error shader reads only the `@group(0)` camera — and consumes only
   * vertex slot 0, `positionMC`. It matches the colour pipeline's MRT targets,
   * depth format and sample count so it binds in the same render pass.
   * @param {number} md Normalized material-defines key.
   * @param {string} [topology="triangle-list"] Topology of
   *   the failed pipeline, so a failed point-list pipeline's magenta fallback
   *   still draws points (a triangle-list fallback over point vertex data
   *   would rasterize garbage triangles).
   * @returns {GPURenderPipeline}
   * @private
   */
  _getOrCreateErrorPipeline(
    md: number,
    topology: ModelTopologyRealization = MODEL_TOPOLOGY_TRIANGLE_LIST,
  ) {
    const key = topologyVariantKey(md, topology);
    let ep = this._errorPipelines.get(key);
    if (ep) {
      return ep;
    }
    if (!this._errorShaderModule) {
      this._errorShaderModule = this._device.createShaderModule({
        label: "Model PBR error (magenta) shader",
        code: ErrorPipelineWGSL,
      });
    }
    ep = this._device.createRenderPipeline({
      label: "Model PBR ERROR (magenta fallback)",
      layout: this._getOrCreatePipelineLayout(md),
      vertex: {
        module: this._errorShaderModule,
        entryPoint: "vertexMain",
        // Only slot 0 (positionMC) — the command's other vertex buffers stay
        // bound but unused, which is valid.
        buffers: [
          {
            arrayStride: 12,
            stepMode: "vertex",
            attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }],
          },
        ],
      },
      fragment: {
        module: this._errorShaderModule,
        entryPoint: "fragmentMain",
        targets: makeSceneFBTargets(this._presentationFormat, {
          emitsGBuffer: true,
        }),
      },
      primitive: modelPrimitiveState(topology, "none"),
      depthStencil: {
        format: this._depthFormat,
        depthWriteEnabled: true,
        depthCompare: "less-equal",
      },
      multisample:
        this._sampleCount > 1 ? { count: this._sampleCount } : undefined,
    });
    this._errorPipelines.set(key, ep);
    return ep;
  }

  declare getDepthWritePipeline: typeof getDepthWriteModelPipeline;

  declare getSilhouetteModelPipeline: typeof getSilhouetteModelVariantPipeline;

  declare getSilhouetteColorPipeline: typeof getSilhouetteColorVariantPipeline;

  /**
   * Gets or creates a pick pipeline for the given material configuration. It
   * shares the layout and vertex stage of the matching colour pipeline; the
   * fragment entry is `fragmentPickMain`, which emits `material.pickColor`
   * instead of the lit colour, and the fragment target has no blend, because
   * the pick framebuffer has to receive byte-exact pick IDs.
   *
   * Keyed identically to `getPipeline` so a primitive's color and pick
   * pipelines share the same `(alphaMode, doubleSided, materialDefines)`
   * identity. The pick pipeline is only built once per identity per device.
   *
   * @param {number} alphaMode - 0=OPAQUE, 1=MASK, 2=BLEND
   * @param {boolean} doubleSided
   * @param {number} [materialDefines=0] See
   *   {@link WebGPUModelPipelineCache#getPipeline}.
   * @returns {GPURenderPipeline}
   */
  getPickPipeline(
    alphaMode: number,
    doubleSided: boolean,
    materialDefines: number,
  ) {
    //>>includeStart('debug', pragmas.debug);
    recordGetPickPipelineCall();
    //>>includeEnd('debug');
    const md = this._normalizeMaterialDefines(materialDefines);
    const topology = this._primitiveTopology;
    const key = this._metadataVariantKey(
      topologyVariantKey(computeKey(alphaMode, doubleSided, md), topology),
      md,
    );
    let pipeline = this._pickPipelines.get(key);
    if (pipeline) {
      return pipeline;
    }

    // TODO: extend the error-pipeline fallback to the pick, velocity and
    // classification variants.
    // The flat-magenta error pipeline emits the scene-FB G-buffer target shape and
    // can't be a drop-in here (pick draws into the single-target pick FBO); a pick
    // error fallback needs its own pick-FBO-shaped error pipeline.
    //
    // Wall time is recorded inside `createPickPipeline` itself, around only
    // its own `device.createRenderPipeline` call — not here, where it would
    // also capture the two calls immediately below (`_getOrCreateShaderModule`,
    // `_getOrCreatePipelineLayout`), since JS evaluates a call's arguments,
    // left to right, before the call. Timing from out here would measure
    // those two lookups as if they were part of the synchronous pipeline
    // build, which they are not.
    pipeline = createPickPipeline(
      this._device,
      // The pick-gated module: its LOG_DEPTH state follows the pick-fleet
      // switch, not the scene `_logDepthEnabled`.
      this._getOrCreateShaderModule(md, this._pickLogDepthEnabled),
      this._getOrCreatePipelineLayout(md),
      // The authoritative pick target format.
      this._pickFormat,
      this._depthFormat,
      alphaMode,
      doubleSided,
      (md & ShaderDefine.MODEL_HAS_TEXCOORD_1) !== 0,
      (md & ShaderDefine.MODEL_HAS_FEATURE_ID_0) !== 0,
      this._metadataSlotMode(md),
      topology,
      this._pickLogDepthEnabled,
    );
    this._pickPipelines.set(key, pipeline);
    return pipeline;
  }

  /**
   * Gets or creates the snapping-pass pipeline for the given material
   * configuration. It is keyed identically to
   * {@link WebGPUModelPipelineCache#getPickPipeline} so a primitive's colour,
   * pick and snap pipelines share one `(alphaMode, doubleSided,
   * materialDefines, topology)` identity.
   *
   * The module is the same pick-gated module the pick pipeline uses, with
   * LOG_DEPTH following `_pickLogDepthEnabled` rather than the scene switch, so
   * `fragmentSnapMain` writes the same `@builtin(frag_depth)` encoding that
   * `fragmentPickMain` does and the payload phase's depth test stays coherent
   * with the depth the occluder phase wrote.
   *
   * @param {number} alphaMode - 0=OPAQUE, 1=MASK, 2=BLEND
   * @param {boolean} doubleSided
   * @param {number} materialDefines - see {@link WebGPUModelPipelineCache#getPipeline}
   * @returns {GPURenderPipeline}
   */
  getSnapPipeline(
    alphaMode: number,
    doubleSided: boolean,
    materialDefines: number,
  ) {
    const md = this._normalizeMaterialDefines(materialDefines);
    const topology = this._primitiveTopology;
    const key = this._metadataVariantKey(
      topologyVariantKey(computeKey(alphaMode, doubleSided, md), topology),
      md,
    );
    let pipeline = this._snapPipelines.get(key);
    if (pipeline) {
      return pipeline;
    }

    pipeline = createSnapPipeline(
      this._device,
      this._getOrCreateShaderModule(md, this._pickLogDepthEnabled),
      this._getOrCreatePipelineLayout(md),
      SNAP_PAYLOAD_FORMAT,
      this._depthFormat,
      alphaMode,
      doubleSided,
      (md & ShaderDefine.MODEL_HAS_TEXCOORD_1) !== 0,
      (md & ShaderDefine.MODEL_HAS_FEATURE_ID_0) !== 0,
      this._metadataSlotMode(md),
      topology,
      this._pickLogDepthEnabled,
    );
    this._snapPipelines.set(key, pipeline);
    return pipeline;
  }

  declare getPickMetadataPipeline: typeof getPickMetadataVariantPipeline;

  declare getPickHoverPipeline: typeof getPickHoverVariantPipeline;

  declare getPickPrecisePass1Pipeline: typeof getPickPrecisePass1VariantPipeline;

  declare getPickPrecisePass2Pipeline: typeof getPickPrecisePass2VariantPipeline;

  declare getVelocityPipeline: typeof getVelocityVariantPipeline;

  declare getClassificationPipeline: typeof getClassificationVariantPipeline;

  declare getCapturePipeline: typeof getCaptureVariantPipeline;

  /** @returns {GPUBindGroupLayout} */
  get cameraBGL() {
    return this._cameraBGL;
  }

  /** @returns {GPUBindGroupLayout} */
  get materialBGL() {
    return this._materialBGL;
  }

  /**
   * The basic variant of the KHR material bind-group-layout split, with no KHR
   * textures, for materials that set no KHR-extension bit. It pairs with
   * `pipelineLayout_basic` and the no-KHR shader module.
   * @returns {GPUBindGroupLayout}
   */
  get materialBGL_basic() {
    return this._materialBGL_basic;
  }

  /** @returns {GPUPipelineLayout} basic pipeline layout (uses materialBGL_basic) */
  get pipelineLayout_basic() {
    return this._pipelineLayout_basic;
  }

  /** @returns {GPUShaderModule} basic shader module (no KHR sections) */
  get shaderModule_basic() {
    return this._shaderModule_basic;
  }

  /** @returns {GPUTexture} 1×1 white (255,255,255,255) */
  get defaultWhiteTexture() {
    return this._defaultWhiteTexture;
  }

  /** @returns {GPUTexture} 1×1 flat normal (128,128,255,255) */
  get defaultNormalTexture() {
    return this._defaultNormalTexture;
  }

  /** @returns {GPUTexture} 1×1 black (0,0,0,255) */
  get defaultBlackTexture() {
    return this._defaultBlackTexture;
  }

  /** @returns {GPUTextureView} Stable view for a device-shared fallback texture. */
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

  /** @returns {GPUSampler} Default linear-repeat sampler */
  get defaultSampler() {
    return this._defaultSampler;
  }

  /**
   * Build (or retrieve from cache) a `GPUSampler` matching the glTF
   * textureInfo's sampler block. Returns `defaultSampler` when the
   * reader has no sampler metadata (non-glTF texture or legacy path).
   *
   * WebGL sampler enum → WebGPU string translation:
   *   magFilter  NEAREST=9728, LINEAR=9729
   *   minFilter  NEAREST=9728, LINEAR=9729,
   *              NEAREST_MIPMAP_NEAREST=9984, LINEAR_MIPMAP_NEAREST=9985,
   *              NEAREST_MIPMAP_LINEAR=9986, LINEAR_MIPMAP_LINEAR=9987
   *   wrapS/T/R  REPEAT=10497, CLAMP_TO_EDGE=33071, MIRRORED_REPEAT=33648
   *
   * @param {object} textureReader glTF textureInfo; the `.texture._sampler`
   *   field carries the sampler metadata as either a CesiumJS Sampler
   *   instance or a plain object with the fields listed above.
   * @returns {GPUSampler}
   */
  getSamplerForReader(textureReader: TextureReaderLike) {
    if (!textureReader || !textureReader.texture) {
      return this._defaultSampler;
    }
    const glSampler =
      textureReader.texture._sampler ||
      textureReader.texture.sampler ||
      textureReader.sampler;
    if (!glSampler) {
      return this._defaultSampler;
    }

    // Read fields — support both Cesium's Sampler class (minificationFilter
    // / magnificationFilter / wrapS / wrapT) and raw glTF sampler objects
    // (minFilter / magFilter / wrapS / wrapT).
    const magEnum = glSampler.magnificationFilter ?? glSampler.magFilter;
    const minEnum = glSampler.minificationFilter ?? glSampler.minFilter;
    const wrapSEnum = glSampler.wrapS;
    const wrapTEnum = glSampler.wrapT;

    const magFilter = _mapGLFilter(magEnum, "linear");
    const minFilterAndMip = _mapGLMinFilter(minEnum);
    const addrU = _mapGLWrap(wrapSEnum);
    const addrV = _mapGLWrap(wrapTEnum);

    // Cache key packs all sampler state into a single string. Identical
    // combinations across textures share a single GPUSampler.
    const key = `${magFilter}|${minFilterAndMip.min}|${minFilterAndMip.mip}|${addrU}|${addrV}`;
    let cached = this._samplerCache.get(key);
    if (cached) {
      return cached;
    }

    cached = this._device.createSampler({
      label: `glTF sampler ${key}`,
      magFilter,
      minFilter: minFilterAndMip.min,
      mipmapFilter: minFilterAndMip.mip,
      addressModeU: addrU,
      addressModeV: addrV,
    });
    this._samplerCache.set(key, cached);
    return cached;
  }

  /** @returns {GPUBuffer} Default normal (0,1,0) as instance-step VB */
  get defaultNormalBuffer() {
    return this._defaultNormalBuffer;
  }

  /** @returns {GPUBuffer} Default tangent (1,0,0,1) as instance-step VB */
  get defaultTangentBuffer() {
    return this._defaultTangentBuffer;
  }

  /** @returns {GPUBuffer} Default UV (0,0) as instance-step VB */
  get defaultUVBuffer() {
    return this._defaultUVBuffer;
  }

  /** @returns {GPUBuffer} Default color (1,1,1,1) as instance-step VB */
  get defaultColorBuffer() {
    return this._defaultColorBuffer;
  }

  /** @returns {GPUBuffer} Default joints (0,0,0,0) as instance-step VB */
  get defaultJointsBuffer() {
    return this._defaultJointsBuffer;
  }

  /** @returns {GPUBuffer} Default weights (0,0,0,0) as instance-step VB */
  get defaultWeightsBuffer() {
    return this._defaultWeightsBuffer;
  }

  /** @returns {GPUBuffer} Default featureId (0) as vertex-step VB. */
  get defaultFeatureIdBuffer() {
    return this._defaultFeatureIdBuffer;
  }

  /** @returns {GPUTextureView} Default IBL cubemap view (mid-grey, 1x1x6). */
  get defaultIBLCubemapView() {
    return this._defaultIBLCubemapView;
  }

  /** @returns {GPUSampler} Default IBL sampler (linear, clamp-to-edge). */
  get defaultIBLSampler() {
    return this._defaultIBLSampler;
  }

  /** @returns {GPUBuffer} Default SH coefficients UBO (zeros + inactive). */
  get defaultSHBuffer() {
    return this._defaultSHBuffer;
  }

  /** @returns {GPUTextureView} Default BRDF LUT view (1×1, scale=1/bias=0). */
  get defaultBrdfLutView() {
    return this._defaultBrdfLutView;
  }

  /** @returns {GPUSampler} Non-filtering sampler for the rg32float BRDF LUT. */
  get defaultBrdfLutSampler() {
    return this._defaultBrdfLutSampler;
  }

  /** @returns {GPUTextureView} 1×1 black placeholder property texture. */
  get defaultPropertyTextureView() {
    return this._defaultPropertyTextureView;
  }

  /** @returns {GPUTexture} 1×1 black placeholder property texture (raw). */
  get defaultPropertyTexture() {
    return this._defaultPropertyTexture;
  }

  /** @returns {GPUSampler} Nearest/clamp sampler for property textures. */
  get propertyTextureSampler() {
    return this._propertyTextureSampler;
  }

  /**
   * Builds the full set of `MAX_PROPERTY_TEXTURES` (texture, sampler)
   * bind-group entries for the property-texture block, which starts at binding
   * 39. `realEntries` supplies the resolved physical textures and samplers from
   * `WebGPUModelMetadata.ensurePropertyTextureResources`; any slot the primitive
   * doesn't use is filled with the 1×1 placeholder and the shared property
   * sampler, so the bind group satisfies every entry in the layout. The
   * generated shader samples the real slots alone, so the placeholders are never
   * read.
   *
   * @param {Array<GPUBindGroupEntry>} [realEntries] resolved property-texture
   *   entries; missing bindings get the placeholder.
   * @returns {Array<GPUBindGroupEntry>}
   */
  propertyTextureEntries(realEntries?: GPUBindGroupEntry[]) {
    const byBinding = new Map();
    if (defined(realEntries)) {
      for (let i = 0; i < realEntries.length; i++) {
        byBinding.set(realEntries[i].binding, realEntries[i]);
      }
    }
    const entries = [];
    for (let k = 0; k < MAX_PROPERTY_TEXTURES; k++) {
      const textureBinding = PROPERTY_TEXTURE_BINDING_BASE + k;
      entries.push(
        byBinding.get(textureBinding) ?? {
          binding: textureBinding,
          resource: this._defaultPropertyTextureView,
        },
      );
    }
    // Single shared sampler binding.
    entries.push(
      byBinding.get(PROPERTY_TEXTURE_SAMPLER_BINDING) ?? {
        binding: PROPERTY_TEXTURE_SAMPLER_BINDING,
        resource: this._propertyTextureSampler,
      },
    );
    return entries;
  }

  /**
   * Builds the (texture, sampler) bind-group entries for the property-table
   * block at bindings 44 and 45. `realEntries` supplies the resolved table
   * texture view and sampler from
   * `WebGPUModelMetadata.ensurePropertyTableResources`; a missing binding is
   * filled with the 1×1 placeholder and the shared property sampler, so the
   * bind group satisfies every entry in the layout. The shader reads the table
   * via `textureLoad`, so the placeholder sampler is never sampled.
   *
   * @param {Array<GPUBindGroupEntry>} [realEntries] resolved property-table
   *   entries; missing bindings get the placeholder.
   * @returns {Array<GPUBindGroupEntry>}
   */
  propertyTableEntries(realEntries?: GPUBindGroupEntry[]) {
    const byBinding = new Map();
    if (defined(realEntries)) {
      for (let i = 0; i < realEntries.length; i++) {
        byBinding.set(realEntries[i].binding, realEntries[i]);
      }
    }
    return [
      byBinding.get(PROPERTY_TABLE_BINDING) ?? {
        binding: PROPERTY_TABLE_BINDING,
        resource: this._defaultPropertyTextureView,
      },
      byBinding.get(PROPERTY_TABLE_SAMPLER_BINDING) ?? {
        binding: PROPERTY_TABLE_SAMPLER_BINDING,
        resource: this._propertyTextureSampler,
      },
    ];
  }

  /**
   * Returns a fresh array of `entries[]` objects (bindings 26-32) for
   * the merged group 1 bind group when no feature ID resources are
   * available. The renderer splices these into the merged-group-1
   * `entries[]` so the BG validates against the materialBGL layout.
   * @returns {Array<GPUBindGroupEntry>}
   */
  defaultFeatureIdEntries() {
    return this._defaultFeatureIdEntries();
  }

  /** @returns {GPUBindGroupLayout} Merged group-2 BGL (skinning + morph + instancing) */
  get instanceBGL() {
    return this._instanceBGL;
  }

  /** @returns {GPUBindGroup} Default merged group-2 bind group (all-placeholder resources) */
  get defaultInstanceBindGroup() {
    return this._defaultInstanceBG;
  }

  // Accessors for the underlying default buffers. The renderer composes merged
  // group 2 bind groups per frame; when a primitive lacks skinning, morph or
  // instancing data, the corresponding slot binds the default placeholder
  // buffer here.
  /** @returns {GPUBuffer} Identity 4×4 joint matrices storage buffer */
  get defaultJointBuffer() {
    return this._defaultJointBuffer;
  }
  /** @returns {GPUBuffer} Zero-filled morph deltas storage buffer */
  get defaultMorphDeltaBuffer() {
    return this._defaultMorphDeltaBuffer;
  }
  /** @returns {GPUBuffer} Zero-filled morph weights uniform buffer */
  get defaultMorphWeightBuffer() {
    return this._defaultMorphWeightBuffer;
  }
  /** @returns {GPUBuffer} Identity 4×4 instance transform storage buffer */
  get defaultInstancingBuffer() {
    return this._defaultInstancingBuffer;
  }

  /**
   * Destroys all cached pipelines and default resources.
   */
  destroy() {
    this._lifecycleEpoch++;
    this._pipelines.clear();
    // Drop in-flight colour async compiles too. Their descriptors baked the
    // now-stale format and mode; the `.then` also carries a
    // scene-format-generation guard so a stale resolve never writes back.
    this._pendingColorPipelines.clear();
    // Drop pick pipelines too. A `GPURenderPipeline` is released by the garbage
    // collector once all references go away, and clearing the map releases the
    // cache's reference. Same lifecycle as `_pipelines`.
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
      // The release detaches the shared lease before draining native owners,
      // then rethrows the first drain error. The field is nulled in a `finally`
      // so a throwing release cannot leave this cache holding a lease it has
      // already given back, mirroring the constructor error paths above.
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

// The class members declared above whose functions live in the companion
// modules, defined on the prototype as class methods are: writable,
// configurable and not enumerable.
const prototypeMembers = {
  maybeUpdateForLogDepth: updateModelLogDepth,
  maybeUpdateForPickLogDepth: updateModelPickLogDepth,
  maybeUpdateForSplit: updateModelSplit,
  maybeUpdateForModelColor: updateModelColorFlag,
  maybeUpdateForSilhouette: updateModelSilhouette,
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
};
for (const [name, value] of Object.entries(prototypeMembers)) {
  Object.defineProperty(WebGPUModelPipelineCache.prototype, name, {
    value,
    writable: true,
    enumerable: false,
    configurable: true,
  });
}

// Export alpha mode constants for use by WebGPUModelRenderer
WebGPUModelPipelineCache.ALPHA_OPAQUE = ALPHA_OPAQUE;
WebGPUModelPipelineCache.ALPHA_MASK = ALPHA_MASK;
WebGPUModelPipelineCache.ALPHA_BLEND = ALPHA_BLEND;

export default WebGPUModelPipelineCache;
