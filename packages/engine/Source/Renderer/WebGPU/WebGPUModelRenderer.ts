/**
 * Comprehensive WebGPU rendering of glTF Model instances with full PBR support.
 *
 * Architecture:
 * - Model.update() runs the WebGL pipeline stages → populates renderResources
 * - Model.submitDrawCommands() delegates to this renderer via feature renderer
 * - Shared extractors (ModelMaterialInfo, ModelPrimitiveGeometry,
 *   ModelSkinData) supply renderer-agnostic data, from which WebGPU GPU
 *   resources are created
 *
 * Supports:
 * - Metallic-Roughness PBR (baseColor, normal, MR, emissive, occlusion textures)
 * - Specular-Glossiness PBR (diffuse, specGloss textures)
 * - Unlit materials
 * - Alpha modes (OPAQUE, MASK, BLEND)
 * - Double-sided rendering
 * - Vertex colors
 * - Normal mapping via tangent space
 * - Model-space RTE (camera encoded in model space, NOT per-vertex high/low)
 * - Skeletal animation / Skinning (joint matrices via storage buffer)
 *
 * @private
 * @module WebGPUModelRenderer
 */
import BoundingSphere from "../../Core/BoundingSphere.js";
import Cartesian3 from "../../Core/Cartesian3.js";
import defined from "../../Core/defined.js";
import Matrix4 from "../../Core/Matrix4.js";
import oneTimeWarning from "../../Core/oneTimeWarning.js";
import {
  warnWebGPUFallbackOnce,
  type FallbackLogContext,
} from "./WebGPUFallbackWarning.js";
import {
  createMaterialInfoView,
  getOrCreateMaterialInfo,
  AlphaModes,
  MaterialFlags,
} from "../../Scene/Model/ModelMaterialInfo.js";
import {
  extractPrimitiveGeometry,
  normalizeColorData,
} from "../../Scene/Model/ModelPrimitiveGeometry.js";
import {
  computeReference2DPosition,
  projectPositionsTo2D,
} from "../../Scene/Model/SceneMode2DPipelineStage.js";
import { extractSkinData } from "../../Scene/Model/ModelSkinData.js";
import { ensureMorphTargetResources } from "./WebGPUModelMorphTargets.js";
import { ensureInstancingResources } from "./WebGPUModelInstancing.js";
import {
  ensureFeatureIdResources,
  encodeFeatureIdCompatibilityToken,
  getSelectedImplicitFeatureId,
  synthesizeImplicitFeatureIdData,
} from "./WebGPUModelFeatureId.js";
import { resolveWebGPUModelMetadata } from "./WebGPUModelMetadataCache.js";
import { generateMetadataPickWGSL } from "../../Scene/Model/MetadataWGSLPipelineStage.js";
// The enum the WebGL model feature renderer consults
// (ModelDrawCommand.pushCommands) to decide whether the per-feature translucent
// twin is needed. Values: ALL_OPAQUE (0) / ALL_TRANSLUCENT (1) /
// OPAQUE_AND_TRANSLUCENT (2).
import StyleCommandsNeeded from "../../Scene/Model/StyleCommandsNeeded.js";
import Pass from "../Pass.js";
import ColorBlendMode from "../../Scene/ColorBlendMode.js";
import SceneMode from "../../Scene/SceneMode.js";
// Shared silhouette-ID counter. WebGL's ModelSilhouettePipelineStage assigns
// `model._silhouetteId` from this static counter; on WebGPU the same stage runs
// during the shared scene-graph draw-command build, so the assignment here is
// only a fallback for when the stage has not run yet. Sharing the counter keeps
// stencil references unique across both backends.
import ModelSilhouettePipelineStage from "../../Scene/Model/ModelSilhouettePipelineStage.js";
import EdgeDisplayMode from "../../Scene/EdgeDisplayMode.js";
import WebGPUBuffer from "./WebGPUBuffer.js";
import WebGPUDrawCommand from "./WebGPUDrawCommand.js";
// Every group-0 block — the camera for the main view, a transformed node, the
// SCENE2D IDL duplicate or an env-capture face, plus the single
// model-and-view-wide light block those cameras pair with — is acquired here.
// Both `cameraBGL` bindings declare `hasDynamicOffset`, so this is the only
// sanctioned producer of a group-0 bind group for the model path.
import {
  type ModelCameraBinding,
  type ModelViewLightSlice,
} from "./WebGPUModelCameraArena.js";
import WebGPUModelPipelineCache, {
  recordModelPickCommandEmitted,
  recordModelPickReadyGateSkip,
} from "./WebGPUModelPipelineCache.js";
import { createEffectsBindGroup } from "./WebGPUEffectsBindGroup.js";
import { ShaderDefine } from "./WebGPUShaderDefines.js";
import {
  WebGPUModelPreparationDemand,
  classifyWebGPUModelPreparationDemand,
  consumeWebGPUModelPreparationAdmissionGap,
  getWebGPUModelPreparationStatistics,
  markWebGPUModelPreparationRejected,
  recordWebGPUModelPreparationDecision,
} from "./WebGPUModelPreparationAdmission.js";
import {
  CAMERA_LOG_FACTOR_FLOAT,
  CAMERA_LOG_NEAR_FLOAT,
  isWebGPULogDepthActive,
  isWebGPUPickLogDepthActive,
  packCameraLogDepthLanes,
} from "./WebGPULogDepth.js";
import {
  attachPickToColorCommand,
  attachPickVariantsToColorCommand,
  attachSnapToColorCommand,
  attachPickMetadataToColorCommand,
  ensurePickId,
} from "./WebGPUPickCommandHelpers.js";
import {
  extractEdgeGeometry,
  createEdgeEmitterCache,
  ensureEdgeEmitterPipeline,
  ensureEdgeEmitterSnapPipeline,
  createEdgePrimitiveResources,
  writeEdgeEmitterUniforms,
  type EdgePrimitiveResources,
} from "./WebGPUEdgeVisibilityEmitter.js";

import {
  type MaterialInfo,
  MERGED_MATERIAL_SLOT_PRIMARY,
  MERGED_MATERIAL_SLOT_SILHOUETTE,
  MERGED_MATERIAL_SLOT_TRANSLUCENT,
  type ModelDrawCommand,
  type ModelLike,
  type ModelMetadataDescriptor,
  type ModelWebGPUCache,
  type PipelineCacheLike,
  type PrimitiveGeometry,
} from "./WebGPUModelTypes.js";
import {
  CAMERA_UNIFORM_SIZE,
  type CaptureRecord,
  type FeatureIdResourcesLike,
  FLAG_HAS_INSTANCING,
  type InstancingResourcesLike,
  MATERIAL_UNIFORM_SIZE,
  type ModelRenderContext,
  type MorphTargetResourcesLike,
  type SceneCaptureModelsLike,
} from "./WebGPUModelStageTypesAndConstants.js";
import {
  createMaterialTextures,
  disposeStaleWebGPUModelCache,
  refreshDeferredModelTextures,
  subscribeWebGPUModelCacheInvalidation,
} from "./WebGPUModelMaterialTextures.js";
import {
  getCurrentModelLightShadowMap,
  getModelCommandShadowFlags,
  getModelShadowCastLayout,
  getStyledTranslucentModelShadowFlags,
  isModelShadowCastingActive,
  isModelShadowPassActive,
  isModelShadowReceivingActive,
  updateModelShadowCastUniform,
  upsertModelCapturePublishEntry,
} from "./WebGPUModelShadowAndCaptureHelpers.js";
import {
  destroyPrimitiveCacheResources,
  destroyWebGPUModelResources,
  disposeWebGPUModelCache,
} from "./WebGPUModelCacheCleanup.js";
import {
  applyCustomShaderTranslucency,
  applyPrimitiveMetadataToPipelineCache,
  createGPUTextureFromReader,
  createVertexBuffer,
  ensureJointMatricesBuffer,
  ensureModelCustomShaderResources,
  ensurePrevJointMatricesBuffer,
  expandColorsToRGBA,
  getCustomShaderEntries,
  getGeometryAnnotationMask,
  getPrimitiveGeometryView,
  hasMaterialGenerationChanged,
  resolveCustomShaderAlphaMode,
  shouldPrepareModelCustomShaderResources,
} from "./WebGPUModelBuffersAndCustomShaders.js";
import {
  acquireModelCameraBinding,
  computeModel2DBoundingVolume,
  getOrCreateModelCaptureCommands,
  isIdentityMatrix4,
  overrideProject2DNormalMatrix,
  packCameraUniforms,
  prepareModelViewLightSlice,
  preparePackedJointHistoryForFrame,
  resolvePreviousMatrixForFrame,
  scratchIdl2DModelMatrix,
  scratchNodeModelMatrix,
  scratchPrevIdl2DModelMatrix,
  scratchProject2DNodeWorld,
  scratchProject2DWorldOrigin,
} from "./WebGPUModelCameraAndCapturePack.js";
import {
  ensurePrimitiveCache,
  getModelTextureEntries,
} from "./WebGPUModelPrimitiveCacheBuilder.js";
import {
  createPackedMaterialUploadState,
  packLightUniforms,
  packMaterialUniforms,
  uploadPackedMaterialUniformsIfChanged,
} from "./WebGPUModelMaterialAndLightPack.js";
import {
  getOrCreateMergedInstanceBindGroup,
  getOrCreateMergedMaterialBindGroup,
  getOrCreateModelIBLEntries,
} from "./WebGPUModelIBLAndInstanceBindGroups.js";
import {
  scratchEdgeLogLanes,
  scratchEdgeMV,
  scratchEdgeMVArray,
  scratchEdgeMVP,
  scratchEdgeMVPArray,
} from "./WebGPUModelPrimitiveDerivedAndEdges.js";
import { packPunctualLights } from "./WebGPUModelLightUniformPack.js";

/**
 * Updates or creates WebGPU draw commands for a Model.
 * Called from Model.submitDrawCommands() via the feature renderer.
 * Commands are pushed to frameState.commandList.
 *
 * Iterates sceneGraph._runtimeNodes → runtimeNode.runtimePrimitives
 * to access each node's skinning data alongside its primitives.
 *
 * @param {Model} model - The Model instance
 * @param {FrameState} frameState
 */
function updateWebGPUModel(
  model: ModelLike,
  frameState: CesiumFrameState,
  pipelineWarmupOnly = false,
) {
  if (!model.show || (!model.ready && !pipelineWarmupOnly)) {
    return;
  }

  // Surface silent feature gaps that the WebGPU model path does not yet
  // honor, once per context, in release builds too, instead of letting the
  // feature appear to work when it silently no-ops.
  // A customShader with native WGSL text runs the real native-WGSL path
  // below. Only a GLSL-only customShader (no `wgslFragmentShaderText`)
  // warns and no-ops on WebGPU; there is no GLSL-to-WGSL translation.
  if (
    defined(model.customShader) &&
    !defined(model.customShader.wgslFragmentShaderText) &&
    !defined(model.customShader.wgslVertexShaderText)
  ) {
    warnWebGPUFallbackOnce(
      frameState.context as unknown as FallbackLogContext,
      "model-custom-shader",
      "glsl-only",
      () =>
        "Model.customShader with GLSL-only text is not supported on WebGPU. " +
        "Supply wgslFragmentShaderText / wgslVertexShaderText for a " +
        "native-WGSL customShader. The GLSL is ignored; the model renders " +
        "with the standard PBR pipeline.",
    );
  }

  // Reject only a provably camera-outside standalone model during an ordinary
  // SCENE3D render. The classifier is intentionally
  // conservative: shadow casters, scene capture, tiles, classifiers, pick,
  // offscreen, non-3D, stereo-capable, and malformed/unknown state all retain
  // the existing renderer unchanged. This gate precedes the first device read,
  // cache allocation, upload, effects preparation, or command construction.
  const context = frameState.context as unknown as ModelRenderContext;
  // Diagnostics are opt-in so the normal hot path pays only one boolean read;
  // no statistics object is allocated and no counter work runs by default.
  const preparationStatistics =
    context._webgpuModelPreparationDiagnosticsEnabled === true
      ? getWebGPUModelPreparationStatistics(frameState, context)
      : undefined;
  const preparationDecision = classifyWebGPUModelPreparationDemand(
    model,
    frameState,
    context,
  );
  if (defined(preparationStatistics)) {
    recordWebGPUModelPreparationDecision(
      preparationStatistics,
      preparationDecision,
    );
  }
  if (preparationDecision.demand === WebGPUModelPreparationDemand.REJECTED) {
    markWebGPUModelPreparationRejected(model);
    return;
  }

  const resetTemporalHistory = consumeWebGPUModelPreparationAdmissionGap(model);
  const preparationWork = preparationStatistics?.work;
  if (defined(preparationWork)) {
    preparationWork.preparationRuns++;
    if (resetTemporalHistory) {
      preparationWork.temporalHistoryResets++;
    }
  }
  const commandListStart = defined(preparationWork)
    ? frameState.commandList.length
    : 0;

  // Compute (or refresh) the model-level native-WGSL customShader resources:
  // the generated WGSL chunk and class hash, the packed uniforms UBO, and the
  // resolved custom-texture bind-group entries. Stored on the model cache below
  // so every primitive of this model prepends the same chunk and binds the same
  // UBO and textures. Rebuilt when the customShader reference changes; the UBO
  // contents are refreshed every frame, which is cheap, so `setUniform` updates
  // take effect.
  //>>includeStart('debug', pragmas.debug);
  // model.classificationType routes through
  // `pipelineCache.getClassificationPipeline` and emits at the matching
  // TERRAIN/3D-Tile classification pass. The depth-sample classifier
  // FS samples the same `globeDepthTex` (group 3 binding 15) the four
  // classifier renderers use, so model classifiers participate in the
  // shared depth-sample architecture without per-renderer plumbing.
  //>>includeEnd('debug');

  const commandList = frameState.commandList;
  const device = context.device;
  const resourceGeneration = context.resourceGeneration ?? 0;
  disposeStaleWebGPUModelCache(model, device, resourceGeneration);
  const isClassifier = defined(model.classificationType);
  const colorShadowFlags = getModelCommandShadowFlags(
    model.shadows,
    isClassifier,
    true,
  );
  const nonColorShadowFlags = getModelCommandShadowFlags(
    model.shadows,
    isClassifier,
    false,
  );
  const styledTranslucentShadowFlags =
    getStyledTranslucentModelShadowFlags(colorShadowFlags);
  const castShadows = colorShadowFlags.castShadows;
  const receiveShadows = colorShadowFlags.receiveShadows;
  const shadowPassActive = isModelShadowPassActive(frameState);
  const shadowCastingActive = isModelShadowCastingActive(
    castShadows,
    frameState,
  );
  const shadowCameraPositionWC =
    context.uniformState?.cameraPosition ??
    frameState.camera?.positionWC ??
    Cartesian3.ZERO;

  // Frame-owned mip-generation sink for the fallback texture path
  // (createGPUTextureFromReader when a model texture is not stub-backed). The
  // stub path already generates its own chain at upload, so this only covers
  // the secondary branch. Undefined on a context that exposes no sink, in
  // which case the fallback stays single-level.
  // Initialize model cache
  if (!defined(model._webgpuCache)) {
    const fmt = context.scenePipelineFormat || "bgra8unorm";
    const depthFmt = context.depthFormat || "depth24plus-stencil8";
    const pipelineCache = new WebGPUModelPipelineCache(
      device,
      fmt,
      depthFmt,
      // Central async pipeline cache, so the color pipeline resolves through
      // `createRenderPipelineAsync` instead of a synchronous mid-draw
      // `device.createRenderPipeline`. Null (a WebGL stub, or a context that
      // exposes no cache) keeps the synchronous fallback.
      context.webgpuPipelineCache ?? null,
      resourceGeneration,
    ) as unknown as PipelineCacheLike;
    const newCache: ModelWebGPUCache = {
      device,
      resourceGeneration,
      pipelineCache,
      // Bind the context sinks once per exact model-cache generation. Binding
      // them in every update would allocate two fresh functions on the render
      // hot path even after every texture had reached steady state.
      _enqueueTextureMipGeneration:
        typeof context.enqueueTextureMipGeneration === "function"
          ? context.enqueueTextureMipGeneration.bind(context)
          : undefined,
      _cancelTextureMipGeneration:
        typeof context.cancelTextureMipGeneration === "function"
          ? context.cancelTextureMipGeneration.bind(context)
          : undefined,
      // CPU staging only; the camera and light GPU bytes live in the
      // context-owned per-frame arena. `lightData` is model-level because the
      // block it stages is model-level: one byte-identical copy serves every
      // primitive.
      cameraData: null,
      lightData: null,
      primitives: {}, // keyed by "nodeIdx_primIdx"
      geometryViews: {}, // mutable annotation views, keyed like primitives
      nodes: {}, // per-node skinning data, keyed by nodeIdx
    };
    model._webgpuCache = newCache;
    try {
      subscribeWebGPUModelCacheInvalidation(model, newCache, context);
    } catch (error) {
      // Subscription is part of cache construction: never publish a half-cache
      // or retain its shared generation lease when registration fails.
      disposeWebGPUModelCache(model, newCache);
      throw error;
    }
  }
  const cache = model._webgpuCache;
  const enqueueMip = cache._enqueueTextureMipGeneration;
  const pipelineCache = cache.pipelineCache;

  // (Re)build the model-level native-WGSL customShader resources.
  if (shouldPrepareModelCustomShaderResources(model, cache)) {
    if (defined(preparationWork)) {
      preparationWork.customShaderPreparations++;
    }
    ensureModelCustomShaderResources(device, model, cache, pipelineCache);
  }

  // Publish this model's camera-independent draw records so the
  // dynamic-environment-map capture pass can replay it into the 6 cube faces
  // next frame. Gated on the context flag `context.sceneCaptureReflections`;
  // when it is off nothing is published, `_webgpuSceneCaptureModels` stays
  // null, and the capture pass's model replay is a no-op that leaves the
  // globe-only capture byte-identical. The publish object is reset once per
  // frame (frameNumber guard) and upserted for every model the feature renderer
  // processes this frame. A pick/offscreen mini-frame can share frameNumber
  // with the main render, so republishing the same model replaces its stale
  // records instead of leaving two entries for next frame's replay.
  // `buildCaptureCommands` is a stable function
  // reference so the capture pass can build per-face descriptors without a
  // static import of this renderer, which would be a circular import.
  const wantCapturePublish =
    !pipelineWarmupOnly && context.sceneCaptureReflections === true;
  let captureRecords: CaptureRecord[] | null = null;
  let capturePublishEntry: SceneCaptureModelsLike["models"][number] | null =
    null;
  if (wantCapturePublish) {
    const frameNumber = frameState.frameNumber ?? 0;
    let pub = context._webgpuSceneCaptureModels;
    if (!pub || pub.frameNumber !== frameNumber) {
      pub = {
        frameNumber,
        models: [],
        buildCaptureCommands: getOrCreateModelCaptureCommands,
      };
      context._webgpuSceneCaptureModels = pub;
    }
    captureRecords = [];
    capturePublishEntry = {
      model,
      pipelineCache,
      records: captureRecords,
    };
    upsertModelCapturePublishEntry(pub.models, capturePublishEntry);
  }

  // Drop per-primitive pipeline refs when the scene pipeline format
  // generation bumps (an HDR or MSAA toggle). The pipelineCache wipes
  // its own cache via maybeUpdateForSceneFormat, but the per-primitive
  // cache holds direct references that still point at the old pipeline
  // objects, so they are re-fetched from the now-empty pipelineCache
  // per primitive in the per-frame loop below, where each primitive
  // re-fires `pc.pipeline = pipelineCache.getPipeline(...)`.
  // Lazy-allocated variants (pick/velocity/translucent/depth-write)
  // drop to undefined and are re-fetched on next use.
  const previousGen = pipelineCache._sceneFormatGeneration;
  pipelineCache.maybeUpdateForSceneFormat(context);
  // Renderer-wide log depth: mirror the master switch into the pipeline
  // cache. A flip wipes pipelines so modules recompile with or without the
  // LOG_DEPTH define.
  const logDepthFlipped = pipelineCache.maybeUpdateForLogDepth(
    isWebGPULogDepthActive(
      context as unknown as Parameters<typeof isWebGPULogDepthActive>[0],
      frameState,
    ),
  );
  // Mirror the separate pick-fleet master switch into the pipeline cache. A
  // flip wipes only the pick pipeline maps, so the 3 pick fragment entries and
  // the 2 BLEND precise-pass pipelines recompile their module with or without
  // the LOG_DEPTH define. It defaults to false, leaving pick modules without a
  // LOG_DEPTH define and the hyperbolic pick byte-identical.
  const pickLogDepthFlipped = pipelineCache.maybeUpdateForPickLogDepth(
    isWebGPUPickLogDepthActive(
      context as unknown as Parameters<typeof isWebGPUPickLogDepthActive>[0],
      frameState,
    ),
  );
  // Mirror model.splitDirection into the per-model pipeline cache. A flip
  // wipes pipelines so modules recompile with or without
  // MODEL_SPLIT_ENABLED, matching WebGL's ModelSplitterPipelineStage.
  // splitDirection: -1 LEFT / 0 NONE / +1 RIGHT.
  const modelSplitDirection =
    typeof model.splitDirection === "number" ? model.splitDirection : 0.0;
  const splitFlipped = pipelineCache.maybeUpdateForSplit(
    modelSplitDirection !== 0.0,
  );
  // The split cutoff in framebuffer pixels — WebGL keeps this in pixel
  // space as `czm_splitPosition` (`frameState.splitPosition *
  // drawingBufferWidth`), and WGSL fragCoord.x is framebuffer pixels too.
  const modelSplitPositionPx =
    (typeof frameState?.splitPosition === "number"
      ? frameState.splitPosition
      : 0.0) * (context?.drawingBufferWidth ?? 0.0);
  // Mirror `defined(model.color)` into the per-model pipeline cache. A flip
  // wipes pipelines so modules recompile with or without MODEL_HAS_COLOR,
  // matching WebGL's ModelColorPipelineStage.
  // The blend scalar matches WebGL's `ColorBlendMode.getColorBlend`:
  // 0 = HIGHLIGHT, 1 = REPLACE, (0,1] = MIX amount (0 reserved for
  // HIGHLIGHT, so MIX clamps to EPSILON4).
  const modelColor = model.color;
  const modelHasColor = defined(modelColor);
  const modelColorFlipped =
    pipelineCache.maybeUpdateForModelColor(modelHasColor);
  const modelColorBlend = modelHasColor
    ? ((
        ColorBlendMode as unknown as {
          getColorBlend(mode: unknown, amount: number): number;
        }
      ).getColorBlend(model.colorBlendMode, model.colorBlendAmount) ?? 0.0)
    : 0.0;
  // Mirror WebGL's `Model.hasSilhouette()` predicate (silhouetteSize > 0 &&
  // silhouetteColor.alpha > 0 && !classificationType && stencil support) into
  // the per-model pipeline cache. A flip wipes pipelines so modules recompile
  // with or without MODEL_SILHOUETTE. The scene depth format is
  // `depth24plus-stencil8` by construction, but the guard stays so a
  // depth-only format cannot request stencil-state pipelines.
  const silhouetteSupported =
    `${context.depthFormat ?? "depth24plus-stencil8"}`.includes("stencil");
  const modelHasSilhouette =
    silhouetteSupported &&
    typeof model.silhouetteSize === "number" &&
    model.silhouetteSize > 0.0 &&
    (model.silhouetteColor?.alpha ?? 0.0) > 0.0 &&
    !defined(model.classificationType);
  const silhouetteFlipped =
    pipelineCache.maybeUpdateForSilhouette(modelHasSilhouette);
  // Per-frame silhouette scalars (WebGL ModelSilhouetteStageVS.glsl math,
  // pre-folded on the CPU because the WGSL camera UB carries no
  // standalone projection/viewport):
  //   expandX/Y = proj[0][0] / proj[1][1] · silhouetteSize · pixelRatio
  //               / drawingBufferWidth   (czm_viewport.z ≡ buffer width)
  // Uses `context.drawingBufferWidth` directly rather than
  // `uniformState.viewportCartesian4`, which is zero-initialized at
  // feature-renderer update time.
  let silhouetteStencilRef = 0;
  let silhouetteExpandX = 0.0;
  let silhouetteExpandY = 0.0;
  let silhouetteTranslucent = false;
  if (modelHasSilhouette) {
    if (!defined(model._silhouetteId)) {
      model._silhouetteId = ++(
        ModelSilhouettePipelineStage as unknown as { silhouettesLength: number }
      ).silhouettesLength;
    }
    // Wrap around after the 8-bit stencil limit (WebGL
    // `deriveSilhouetteModelCommand` parity).
    silhouetteStencilRef = model._silhouetteId % 255;
    const silhouetteProj = context.uniformState?.projection;
    const proj00 = defined(silhouetteProj) ? silhouetteProj[0] : 1.0;
    const proj11 = defined(silhouetteProj) ? silhouetteProj[5] : 1.0;
    const silhouettePixelRatio =
      typeof frameState.pixelRatio === "number" ? frameState.pixelRatio : 1.0;
    const silhouetteScale =
      (model.silhouetteSize * silhouettePixelRatio) /
      (context.drawingBufferWidth || 1);
    silhouetteExpandX = proj00 * silhouetteScale;
    silhouetteExpandY = proj11 * silhouetteScale;
    silhouetteTranslucent = model.silhouetteColor.alpha < 1.0;
  }
  // Derived silhouette-colour commands are collected per model and
  // pushed after every base command of this model, matching WebGL
  // `ModelSceneGraph.pushDrawCommands` ordering, so the rim does not
  // draw on top of the model's own later primitives.
  const silhouetteColorCommands = [];
  // A log-depth flip needs the same per-primitive direct-reference drop as
  // a scene-format change: `pc.pipeline` and its siblings point at wiped
  // pipelines.
  const sceneFormatChanged =
    previousGen !== pipelineCache._sceneFormatGeneration ||
    logDepthFlipped ||
    // A pick-log flip wipes the pick pipeline maps, so the per-primitive
    // `pc.pickPipeline` direct refs must be dropped and re-fetched, the same
    // as for a scene-format or scene-log flip.
    pickLogDepthFlipped ||
    splitFlipped ||
    modelColorFlipped ||
    silhouetteFlipped;
  if (sceneFormatChanged) {
    const primKeys = Object.keys(cache.primitives);
    for (let i = 0; i < primKeys.length; i++) {
      const pc = cache.primitives[primKeys[i]];
      if (defined(pc)) {
        pc.pipeline = null;
        pc.pickPipeline = undefined;
        pc.depthWritePipeline = undefined;
        pc.velocityPipeline = undefined;
        pc.translucentPipeline = undefined;
        // Silhouette variants are direct refs into the wiped maps too.
        pc.silhouettePipeline = undefined;
        pc.silhouetteColorPipeline = undefined;
        // Tag for the per-frame loop so it re-fetches pc.pipeline
        // before the command emission below (the initial pipeline
        // assignment lives inside ensurePrimitiveCache which only
        // runs once per primitive lifecycle).
        pc._pipelineNeedsRefetch = true;
      }
    }
  }

  // Use the scene graph's _computedModelMatrix which folds in:
  //   model.modelMatrix * components.transform * _axisCorrectionMatrix
  //     * scale(model.computedScale)
  // Falling back to model.modelMatrix omits glTF root transform, axis
  // correction (Z-up → Y-up), and the user-supplied scale — which made
  // models render at the wrong scale (typically 1× instead of computedScale,
  // e.g. CesiumAir.glb collapsing to a few pixels at scale=4) and with the
  // wrong axis orientation. The same field is what the upstream WebGL
  // ModelDrawCommand uses (see ModelSceneGraph).
  // In SCENE2D / COLUMBUS_VIEW / MORPHING the scene graph's projected-frame
  // matrix is used instead. WebGL's ModelMatrixUpdateStage swaps to
  // `_computedModelMatrix2D` (Transforms.basisTo2D over the 3D matrix,
  // computed by ModelSceneGraph.updateModelMatrix whenever the mode or
  // model matrix changes; Model.updateSceneMode sets
  // `_updateModelMatrix = true` on every mode flip, so it is never stale
  // here). All downstream consumers — the packCameraUniforms RTE encode,
  // per-node matrices, shadow-cast UB, edge-emitter MVP, TAA prev-matrix —
  // derive from this one local, so the substitution is complete.
  // `uniformState.view/projection/cameraPosition` are already in the same
  // projected frame in these modes, keeping the RTE chain consistent.
  //
  // The `projectTo2D:true` accurate-2D path is different again. When the model
  // opts into accurate 2D projection, WebGL bakes a per-vertex
  // ellipsoid-to-projected reprojection into a dedicated position buffer and
  // morphs the 3D bounding volume into a flat 2D box
  // (SceneMode2DPipelineStage). Critically, with `projectTo2D` set the scene
  // graph does not compute `_computedModelMatrix2D` at all — Model resets draw
  // commands on a mode flip instead of arming `_updateModelMatrix` — so the
  // affine 2D path below has no matrix to use and the model would fall back to
  // its ECEF 3D matrix under a 2D/CV camera and be culled to nothing. Instead
  // each primitive's positions are reprojected on the CPU relative to a single
  // model-level reference point, and the camera UB is driven with a pure
  // translate(reference) matrix; the existing model-space RTE chain then
  // resolves clip space correctly (`rte = projAbs - eyeProj`). Per-primitive
  // reference frames and the IDL-crossing duplicate command remain open.
  const projectTo2DActive =
    model._projectTo2D === true &&
    frameState.mode !== SceneMode.SCENE3D &&
    defined(model._sceneGraph?._computedModelMatrix);

  let modelMatrix;
  let commandBoundingVolume;
  // The backend-neutral scene-graph build computes `_boundingSphere` before
  // native preparation. The public getter intentionally throws until
  // Model.ready, so the pre-ready pipeline lane must consume the internal
  // shared bound. Normal ready-state rendering retains the getter fallback for
  // structural test hosts that do not expose Cesium's private field.
  const modelBoundingSphere =
    model._boundingSphere ?? (model.ready ? model.boundingSphere : undefined);
  // Armed only for a non-projectTo2D model that crosses the antimeridian in
  // SCENE2D, mirroring WebGL's `shouldUse2DCommands`. When set, the emission
  // loop pushes a second,
  // y-shifted copy of each surface command so the half of the model clipped
  // by one viewport is drawn wrapped into the other. Default-off: every other
  // mode/position leaves this false and emits an unchanged command stream.
  let idlDuplicateActive = false;
  let idlShiftAmount2D = 0;
  if (projectTo2DActive) {
    // Reference = accurate CV projection of the model's ECEF world origin.
    // CV-forced (inside computeReference2DPosition) so it keeps its height and
    // stays valid for both SCENE2D and COLUMBUS_VIEW. The per-vertex buffers
    // built in the emission loop subtract this same point.
    const worldOrigin = Matrix4.getTranslation(
      model._sceneGraph._computedModelMatrix,
      scratchProject2DWorldOrigin,
    );
    if (!defined(cache._project2DReference)) {
      cache._project2DReference = new Cartesian3();
      cache._project2DMatrix = new Matrix4();
    }
    const reference = computeReference2DPosition(
      frameState,
      worldOrigin,
      cache._project2DReference,
    );
    modelMatrix = Matrix4.fromTranslation(reference, cache._project2DMatrix);
    // Invalidate cached per-primitive 2D buffers if the reference shifted
    // materially (e.g. the model matrix changed while in 3D, then 2D re-entry)
    // — projectTo2D locks the matrix in 2D/CV so this is normally stable.
    const refKey = `${reference.x.toFixed(3)}_${reference.y.toFixed(3)}_${reference.z.toFixed(3)}`;
    cache._project2DActive = true;
    cache._project2DRefKey = refKey;
    commandBoundingVolume =
      computeModel2DBoundingVolume(model, cache) ?? modelBoundingSphere;
  } else {
    cache._project2DActive = false;
    const use2DMatrix =
      frameState.mode !== SceneMode.SCENE3D &&
      defined(model._sceneGraph?._computedModelMatrix2D);
    modelMatrix = use2DMatrix
      ? model._sceneGraph._computedModelMatrix2D
      : model._sceneGraph?._computedModelMatrix ||
        model.modelMatrix ||
        Matrix4.IDENTITY;
    // Command bounding volume must live in the same frame as the camera —
    // Scene's createPotentiallyVisibleSet culls/bins by it, so an ECEF
    // sphere under a 2D/CV culling volume would cull the model outright.
    // WebGL's ModelDrawCommand carries a per-primitive 2D-transformed BV;
    // the model-level `_boundingSphere2D` (computed alongside
    // `_computedModelMatrix2D`) is the conservative equivalent.
    commandBoundingVolume =
      use2DMatrix && defined(model._sceneGraph._boundingSphere2D)
        ? model._sceneGraph._boundingSphere2D
        : modelBoundingSphere;

    // Decide whether the model straddles the IDL in SCENE2D. This mirrors
    // WebGL `shouldUse2DCommands`
    // (ModelDrawCommand.js): SCENE2D only, never for `projectTo2D` models,
    // tested against the scene graph's model-level `_boundingSphere2D` (the
    // per-command sphere is too tight to detect the crossing). `2πR` is the
    // wrap distance the duplicate is shifted by (`updateModelMatrix2D`).
    if (
      frameState.mode === SceneMode.SCENE2D &&
      use2DMatrix &&
      defined(model._sceneGraph._boundingSphere2D) &&
      defined(frameState.mapProjection)
    ) {
      const bs2D = model._sceneGraph._boundingSphere2D;
      const left = bs2D.center.y - bs2D.radius;
      const right = bs2D.center.y + bs2D.radius;
      const idl2D =
        (frameState.mapProjection as { ellipsoid: { maximumRadius: number } })
          .ellipsoid.maximumRadius * Math.PI;
      if (
        (left < idl2D && right > idl2D) ||
        (left < -idl2D && right > -idl2D)
      ) {
        idlDuplicateActive = true;
        idlShiftAmount2D =
          2.0 *
          Math.PI *
          (frameState.mapProjection as { ellipsoid: { maximumRadius: number } })
            .ellipsoid.maximumRadius;
      }
    }
  }
  // A rejected interval must not become a multi-frame velocity jump on
  // readmission. Initialize/reset the model-level previous transform before
  // any primitive material pack reads it.
  if (!pipelineWarmupOnly) {
    resolvePreviousMatrixForFrame(
      cache,
      "prevModelMatrix",
      modelMatrix,
      resetTemporalHistory,
    );
  }

  // Effects bind group (shadow receive + clipping + CSM).
  //
  // The model pipeline layout includes the effects BGL at @group(7). Rebuild
  // the bind group each frame so the effects UBO (shadow darkness, csmControl
  // flag, clipping plane count, atmosphere LUT control, and so on) reflects the
  // current scene state. Mirrors the pattern in WebGPUGlobeSurfaceRenderer.
  //
  // Scope note: called per-model per-frame. The UB write is 272 bytes
  // and the bind group is a thin metadata wrapper, so the cost is
  // linear in model count × 1 small write. If this becomes a hotspot
  // with many models, cache a scene-wide effects bind group on the
  // frame context and share across all models in the scene.
  // Model updates run before ViewportExecutor.updateShadowMaps refreshes
  // shadowState. Resolve the same-frame light map from frameState.shadowMaps,
  // which Scene populates from the current global toggle before primitives.
  // This prevents prior-frame off/on state from leaking into receive bindings.
  const currentLightShadowMap = getCurrentModelLightShadowMap(
    frameState,
    shadowPassActive,
  );
  const receiveShadowsActive = isModelShadowReceivingActive(
    receiveShadows,
    shadowPassActive,
    defined(currentLightShadowMap),
  );
  const receiveShadowMap = receiveShadowsActive
    ? currentLightShadowMap
    : undefined;
  const csmCandidate = (frameState.context as unknown as ModelRenderContext)
    ?.csmRenderer;
  const csmBinding =
    receiveShadowsActive &&
    frameState.useCascadedShadowMaps === true &&
    defined(csmCandidate) &&
    csmCandidate.enabled === true &&
    defined(csmCandidate.cascadeParamsBuffer) &&
    defined(csmCandidate.cascadeArrayView)
      ? {
          enabled: true,
          paramsBuffer: csmCandidate.cascadeParamsBuffer,
          cascadeArrayView: csmCandidate.cascadeArrayView,
          // Soft-shadow kernel radius, in texels.
          pcfRadius: csmCandidate.pcfRadius,
        }
      : undefined;
  // Gather edge-detection inputs for the inline stage in
  // `ModelPBRComplete.wgsl`. The scene renderer publishes resolved edge
  // MRT views (the CESIUM_3D_TILE_EDGES pass) and the globe packed-depth
  // view (`executeCopyDepth`) on the context each frame. Both must be
  // populated for the gate to flip; when either is missing the code
  // falls through to the placeholder bind group, and the shader's
  // `edgeControl.x <= 0.5` early-out keeps the stage benign.
  const ctx = frameState.context as unknown as ModelRenderContext;
  const edgeColorView = ctx?._edgeColorView ?? null;
  const edgeIdView = ctx?._edgeIdView ?? null;
  const edgeDepthView = ctx?._edgeDepthView ?? null;
  const globeDepthView = ctx?._globeDepthView ?? null;
  const uniformState = ctx?.uniformState;
  const currentFrustum = uniformState?.currentFrustum;
  // Viewport — sourced from context.drawingBufferWidth/Height directly.
  // `uniformState.viewportCartesian4` is zero-initialized at
  // feature-renderer update time, because the feature renderer runs
  // during Scene primitive update, before the per-frame viewport is
  // established. Reading it here would break edge-overlay readiness
  // gating: `!!viewportPx` is truthy on a zero-init Cartesian4 because
  // the object exists, so edges would ship with zw=0, giving a NaN
  // screenUV and a broken edge overlay. Match the canvas dimensions
  // instead.
  const dbw = ctx?.drawingBufferWidth || 1;
  const dbh = ctx?.drawingBufferHeight || 1;
  const edgesReady =
    !!edgeColorView && !!edgeDepthView && !!globeDepthView && !!currentFrustum;
  // The inline stage gates on the same flag the emitter side toggles
  // when feature IDs are populated. The flag
  // is set sticky-true in the per-primitive edge extraction below
  // when at least one primitive in this model emitted a non-zero
  // feature ID, so per-feature gating activates as soon as a model
  // with batch-table-tagged geometry reaches this code path. Models
  // without feature IDs leave the flag false and the inline stage
  // falls back to "always draw on match" (WebGL fail-open).
  const edgesPayload = edgesReady
    ? {
        ready: true,
        edgeColorView,
        edgeIdView,
        edgeDepthView,
        globeDepthView,
        near: currentFrustum.x,
        far: currentFrustum.y,
        viewportWidth: dbw,
        viewportHeight: dbh,
        hasFeatureId: cache.hasEdgeFeatureIds === true,
      }
    : undefined;

  // Wire model.clippingPlanes / model.clippingPolygons through to the
  // effects bind group. `Model` supports both APIs, and without this
  // wiring `model.clippingPlanes = …` produces no visual change, because
  // the scene-wide clipping never applies to models, and
  // `model.clippingPolygons = …` is a complete no-op. The model's
  // collections also need their per-frame `update(frameState)` to run so
  // `_webgpuCache` is populated; `Model.update()` already does that.
  const modelClippingPlanes = model._clippingPlanes;
  const modelClippingPolygons = model._clippingPolygons;
  const effectsOptions = {
    // Model identity is stable across frames; volatile camera/edge bytes must
    // update its bounded slot instead of becoming permanent cache keys.
    owner: model,
    shadowMap: receiveShadowMap,
    csm: csmBinding,
    clippingPlanes:
      modelClippingPlanes !== undefined &&
      modelClippingPlanes.enabled &&
      modelClippingPlanes.length !== 0
        ? modelClippingPlanes
        : undefined,
    clippingPolygons:
      modelClippingPolygons !== undefined &&
      modelClippingPolygons.enabled &&
      modelClippingPolygons.length !== 0
        ? modelClippingPolygons
        : undefined,
    cameraInPlaneSpace: frameState.context.uniformState.cameraPosition,
    edges: edgesPayload,
    // Forward+ clustered lighting. SceneRenderer's
    // _dispatchClusteredLighting hook stashes the dispatcher's per-
    // frame buffers on context._clusteredLightingBuffers each frame.
    // When omitted — for instance in a scene without WebGPUSceneRenderer
    // hooked up — the effects bind group falls back to per-device
    // placeholders and the FS chunk early-outs via activeLightCount=0.
    clusteredLighting: (frameState.context as unknown as ModelRenderContext)
      ._clusteredLightingBuffers,
  };
  if (defined(preparationWork)) {
    preparationWork.effectsPreparations++;
  }
  const fxRes = createEffectsBindGroup(device, frameState, effectsOptions);
  cache.effectsBG = fxRes.bindGroup;
  const receiveShadowMapIsPointLight =
    (
      receiveShadowMap as
        (CesiumShadowMap & { _isPointLight?: boolean }) | undefined
    )?._isPointLight === true;
  if (capturePublishEntry && receiveShadowMapIsPointLight) {
    capturePublishEntry.capturePointEffects = {
      options: effectsOptions,
    };
  }
  if (
    defined(receiveShadowMap) &&
    !receiveShadowMapIsPointLight &&
    !defined(csmBinding) &&
    defined(fxRes.uniformBuffer)
  ) {
    context.enqueueShadowReceiveUniformRefresh?.(
      fxRes.uniformBuffer,
      receiveShadowMap,
    );
  }

  // Process the model by iterating nodes → primitives. This traversal is what
  // exposes each node's skinning data (computedJointMatrices) alongside its
  // primitives.
  const sceneGraph = model._sceneGraph;
  if (!defined(sceneGraph) || !defined(sceneGraph._runtimeNodes)) {
    if (defined(preparationWork)) {
      preparationWork.commandsEmitted += commandList.length - commandListStart;
    }
    return;
  }

  const runtimeNodes = sceneGraph._runtimeNodes;
  // This memo is set only at the first emitted identity-node command.
  // Transformed tile-owned nodes bind their own node camera block and never
  // realize or pack the unused model-level block.
  let rootCameraPreparedThisFrame = false;
  // The model-level camera binding for this update. Deliberately an
  // update-scoped local rather than a cache field: an arena slice belongs to
  // one allocation epoch, so persisting it would let a later frame bind bytes
  // the ring has already handed to someone else.
  let rootCameraBinding: ModelCameraBinding | undefined;
  // The single light block this model and view share, under the same
  // update-scoped-local rule and the same lazy realization as the camera
  // above: a model whose primitives all skip — pipelines still cooking, or a
  // warmup-only pass — never packs or stages it. Every camera acquisition of
  // this update pairs with this exact slice.
  let modelLightSlice: ModelViewLightSlice | undefined;
  // Shadow transform buffers are demand-created at the first emitted caster.
  // Identity-transform nodes share the model host; this per-update memo avoids
  // even repacking/comparing that host when a model has several identity nodes.
  let rootShadowCastUniformReady = false;
  let rootShadowCastModelUB: WebGPUBuffer | undefined;

  for (let nodeIdx = 0; nodeIdx < runtimeNodes.length; nodeIdx++) {
    const runtimeNode = runtimeNodes[nodeIdx];
    if (!defined(runtimeNode)) {
      continue;
    }

    const prims = runtimeNode.runtimePrimitives;
    if (!defined(prims) || prims.length === 0) {
      continue;
    }

    // Apply the per-runtime-node
    // `computedTransform = transformToRoot × transform` to the model
    // matrix so multi-node hierarchies and AGI_articulations /
    // non-skinned animated rigs render at their correct world position.
    // Mirrors WebGL's `ModelMatrixUpdateStage.updateRuntimeNode`, which
    // multiplies `runtimeNode.transform` into the inherited
    // `transformToRoot` before forwarding to `updateDrawCommand`; the
    // result it forwards is `transformToRoot × transform`, exactly what
    // `runtimeNode.computedTransform` returns.
    //
    // `runtimeNode.transformToRoot` is not a substitute: it excludes the
    // node's own transform, which is wrong for any rig with a
    // non-identity local transform — the entire point of articulations.
    //
    // Skinning depends on the same factor. `runtimeNode.computedJointMatrices`
    // (the TAA velocity input) is built with `inverseNodeWorldTransform =
    // inverse(transformToRoot × transform)` baked in, and the cancellation
    // only works when the per-primitive modelMatrix carries the matching
    // `(transformToRoot × transform) = computedTransform`. Skinned rigs whose
    // skin root has any non-identity local or ancestor transform therefore
    // depend on this too.
    const computedTransform = runtimeNode.computedTransform;
    const computedTransformIsIdentity =
      !defined(computedTransform) || isIdentityMatrix4(computedTransform);
    // In the accurate-2D path the node
    // transform is baked per-vertex into the reprojected 2D positions, so the
    // camera UB uses the model-level translate(reference) matrix directly and
    // the per-node transform is collapsed to identity here (the 3D node world
    // matrix that the reprojection consumes is captured separately below).
    const project2DActive = cache._project2DActive === true;
    const transformIsIdentity = project2DActive || computedTransformIsIdentity;
    const nodeModelMatrix = transformIsIdentity
      ? modelMatrix
      : Matrix4.multiplyTransformation(
          modelMatrix,
          computedTransform,
          scratchNodeModelMatrix,
        );
    // Lazily resolved at the first emitted caster for this node. A transformed
    // node owns a distinct UB; identity nodes reuse the root-host memo above.
    let nodeShadowCastUniformReady = false;
    let nodeShadowCastModelUB: WebGPUBuffer | undefined;
    // 3D node world matrix (model 3D world × node transform), independent of
    // the 2D camera matrix, used to reproject this node's positions into 2D.
    let project2DNodeWorld;
    if (project2DActive) {
      const world3D = model._sceneGraph._computedModelMatrix;
      project2DNodeWorld = computedTransformIsIdentity
        ? world3D
        : Matrix4.multiplyTransformation(
            world3D,
            computedTransform,
            scratchProject2DNodeWorld,
          );
    }

    // Extract skinning data for this node (shared, renderer-agnostic)
    const skinData = extractSkinData(runtimeNode);
    const hasSkinning = defined(skinData);

    // Allocate the per-node cache slot unconditionally for any node with a
    // non-identity computedTransform, so the camera buffer and bind group
    // below can be lazily attached to it even when the node has neither
    // skinning nor instancing. Skinning and instancing branches further down
    // extend the same nodeCache shape.
    if (!transformIsIdentity && !defined(cache.nodes[nodeIdx])) {
      cache.nodes[nodeIdx] = {
        jointBuffer: null,
        jointBufferSize: 0,
        skinningBG: null,
        packedJointMatrices: null,
        prevJointBuffer: null,
        prevPackedJointMatrices: null,
        // Per-node camera staging; the GPU bytes live in the per-frame
        // arena.
        cameraData: null,
        // The per-node previous frame's `nodeModelMatrix`. The
        // model-level `cache.prevModelMatrix` is not a substitute: it is
        // correct for static articulations, which are set once and then
        // locked, but produces ghosting under TAA when articulation
        // animations mutate `runtimeNode.transform` per frame. The
        // per-node slot is captured at the end of each node iteration so
        // the next frame's pack reads this frame's value as `prev`.
        prevNodeModelMatrix: null,
      };
    }

    // Per-node skinning: create/update joint matrices GPU buffer
    if (hasSkinning && !pipelineWarmupOnly) {
      if (!defined(cache.nodes[nodeIdx])) {
        cache.nodes[nodeIdx] = {
          jointBuffer: null,
          jointBufferSize: 0,
          skinningBG: null,
          packedJointMatrices: null,
          // Prev-frame mirrors for TAA velocity.
          prevJointBuffer: null,
          prevPackedJointMatrices: null,
          // Per-node previous `nodeModelMatrix`. See above.
          prevNodeModelMatrix: null,
        };
      }
      const nodeCache = cache.nodes[nodeIdx];

      // First frame: full extraction. Subsequent: incremental update.
      if (!defined(nodeCache.packedJointMatrices)) {
        nodeCache.packedJointMatrices = skinData.packedJointMatrices;
        ensureJointMatricesBuffer(device, pipelineCache, nodeCache, skinData);
      } else {
        // Capture the about-to-be-overwritten current matrices as
        // "previous" before applying this frame's pose. Reuses a
        // persistent Float32Array to avoid per-frame
        // allocation. The first capture (no prevPackedJointMatrices
        // yet) lazily allocates a same-size buffer + GPU storage so
        // the velocity pass has a real `t-1` pose to skin against;
        // the FS would otherwise see prev == current and emit zero
        // velocity for the first animated frame.
        preparePackedJointHistoryForFrame(
          runtimeNode,
          nodeCache,
          resetTemporalHistory,
        );
        ensurePrevJointMatricesBuffer(device, nodeCache);
        device.queue.writeBuffer(
          nodeCache.prevJointBuffer,
          0,
          nodeCache.prevPackedJointMatrices,
        );
        device.queue.writeBuffer(
          nodeCache.jointBuffer,
          0,
          nodeCache.packedJointMatrices,
        );
      }
    }

    // Track raw GPU buffers instead of standalone bind groups. The
    // merged group 2 bind group is built per frame at the draw command
    // emission site.
    const nodeJointBuffer =
      hasSkinning && !pipelineWarmupOnly
        ? cache.nodes[nodeIdx].jointBuffer
        : null;
    // Prev-frame joint matrices for TAA velocity. Falls through to null
    // on the first frame so the bind-group builder can substitute the
    // current buffer, which contributes zero skinning velocity — never
    // the identity, which would explode.
    const nodePrevJointBuffer =
      hasSkinning && !pipelineWarmupOnly
        ? cache.nodes[nodeIdx].prevJointBuffer
        : null;

    // GPU Instancing: detect from node.instances and create resources
    const nodeForInst = runtimeNode.node || runtimeNode._node;
    const hasInstancing =
      defined(nodeForInst) && defined(nodeForInst.instances);
    let instanceBuffer = null;
    let instanceCount = 1;

    if (hasInstancing && !pipelineWarmupOnly) {
      if (!defined(cache.nodes[nodeIdx])) {
        cache.nodes[nodeIdx] = {
          jointBuffer: null,
          jointBufferSize: 0,
          skinningBG: null,
          packedJointMatrices: null,
        };
      }
      const nodeCache = cache.nodes[nodeIdx];
      const instRes = ensureInstancingResources(
        device,
        nodeCache,
        runtimeNode,
        model as unknown as Parameters<typeof ensureInstancingResources>[3],
        context as unknown as Parameters<typeof ensureInstancingResources>[4],
      ) as InstancingResourcesLike | undefined;
      if (!defined(instRes)) {
        // A node that advertises instancing cannot fall through to the
        // singleton/default-buffer path when its semantic snapshot is unstable
        // or unavailable. Skip only this node; the empty capture publication
        // above remains authoritative and healthy sibling nodes still render.
        continue;
      }
      instanceCount = instRes.instanceCount;
      instanceBuffer = instRes.storageBuffer;
    }

    // Camera resources are realized only after the first pipeline-backed draw
    // below. This remains undefined for nodes whose pipelines are still
    // cooking or whose primitives never emit a command.
    let nodeCameraBG: GPUBindGroup | null | undefined;
    // The group-0 dynamic offset that pairs with `nodeCameraBG`. Every command
    // variant built for this node (color, IDL duplicate, classifier second
    // pass, pick and its variants, velocity, silhouette, translucent twin)
    // shares this one array; it is never mutated after the arena returns it,
    // so sharing the reference is allocation-free and safe.
    let nodeCameraOffsets: number[] | undefined;

    // Build the y-shifted camera bind group for the IDL-crossing duplicate.
    // Mirrors WebGL `updateModelMatrix2D`: clone the matrix the primary
    // command's camera UB was packed against (`nodeModelMatrix`) and move its
    // translation to the opposite side of the map (`ty -= sign(ty)·2πR`), then
    // pack an RTE camera UB from it. The duplicate takes its own slice from the
    // same per-frame arena as the primary view, so it usually shares the
    // primary command's @group(0) bind group and differs only in the dynamic
    // offset; no pipeline change either way. The CPU staging array is
    // lazy-allocated on the same cache object that hosts the primary view's
    // (`cache` for identity nodes, `cache.nodes[nodeIdx]` otherwise) and only
    // when `idlDuplicateActive` — off-IDL, 3D and CV never allocate or write
    // anything here.

    // Resolve the per-node previous-frame nodeModelMatrix for the
    // velocity pack. The model-level `cache.prevModelMatrix` is correct
    // for static articulations, which are set once and then locked, but
    // produces ghosting under TAA when articulation animations mutate
    // `runtimeNode.transform` per frame. Satellite solar-panel deploy
    // animations, robot-arm articulations and AGI_articulations rigs
    // whose nodes animate while TAA is on all hit this path.
    //
    // For identity-transform nodes the per-node `nodeModelMatrix` equals
    // the model-level `modelMatrix`, so `cache.prevModelMatrix` is also
    // the correct prev; falling back to it costs no per-node storage in
    // the common single-node or static-articulation case.
    //
    // For non-identity nodes, read the per-node slot. First frame
    // (`prevNodeModelMatrix === null`) initializes from this frame's
    // `nodeModelMatrix` so velocity is exactly zero, which is what "no
    // history yet" means and matches TAA's first-frame fallback.
    let prevNodeModelMatrixForPack = nodeModelMatrix;
    if (!pipelineWarmupOnly) {
      const nodeCacheForPrev = cache.nodes[nodeIdx];
      if (transformIsIdentity || !defined(nodeCacheForPrev)) {
        prevNodeModelMatrixForPack = resolvePreviousMatrixForFrame(
          cache,
          "prevModelMatrix",
          modelMatrix,
          resetTemporalHistory,
        );
      } else {
        prevNodeModelMatrixForPack = resolvePreviousMatrixForFrame(
          nodeCacheForPrev,
          "prevNodeModelMatrix",
          nodeModelMatrix,
          resetTemporalHistory,
        );
      }
    }

    let nodeIdlCameraBG: GPUBindGroup | null = null;
    let nodeIdlCameraOffsets: number[] | null = null;
    let nodeIdlModelMatrix2D = null;
    let nodeIdlBoundingSphere2D = null;
    if (idlDuplicateActive && !pipelineWarmupOnly) {
      const idlHost = transformIsIdentity ? cache : cache.nodes[nodeIdx];
      const idlMat = Matrix4.clone(nodeModelMatrix, scratchIdl2DModelMatrix);
      idlMat[13] -= Math.sign(nodeModelMatrix[13]) * idlShiftAmount2D;
      if (!defined(idlHost.cameraData2DIdl)) {
        idlHost.cameraData2DIdl = new Float32Array(CAMERA_UNIFORM_SIZE / 4);
      }
      if (defined(preparationWork)) {
        preparationWork.cameraPacks++;
      }
      // The duplicate's previous-frame matrix is the previous node matrix put
      // through the same y-shift, off its own sign, so the previous camera
      // pair is the exact mirror of the pair packed from `idlMat`.
      const prevIdlMat = Matrix4.clone(
        prevNodeModelMatrixForPack,
        scratchPrevIdl2DModelMatrix,
      );
      prevIdlMat[13] -=
        Math.sign(prevNodeModelMatrixForPack[13]) * idlShiftAmount2D;
      packCameraUniforms(
        idlHost.cameraData2DIdl,
        frameState,
        idlMat,
        prevIdlMat,
      );
      if (defined(preparationWork)) {
        preparationWork.cameraWrites++;
      }
      // The IDL duplicate is a second view of the same node in the same frame.
      // It takes its own arena slice, so its dynamic offset is necessarily
      // distinct from the primary view's while both share one group-0 bind
      // group over the ring page. The light offset is deliberately the same:
      // the wrapped copy shifts the model matrix, not the eye, so the
      // camera-relative light block is byte-identical for both halves of the
      // IDL.
      if (!defined(modelLightSlice)) {
        modelLightSlice =
          prepareModelViewLightSlice(
            device,
            frameState,
            cache,
            model,
            preparationWork,
          ) ?? undefined;
      }
      // A still-undefined slice here is the dead-device degradation described
      // in `resolveModelCameraArenaOwner`: leave `nodeIdlCameraBG` null so the
      // duplicate is never emitted. The primary draw skips below for the same
      // reason.
      const idlBinding = !defined(modelLightSlice)
        ? null
        : acquireModelCameraBinding(
            device,
            frameState,
            pipelineCache,
            idlHost.cameraData2DIdl,
            "Model camera 2D-IDL",
            modelLightSlice,
          );
      if (idlBinding !== null) {
        nodeIdlCameraBG = idlBinding.bindGroup;
        nodeIdlCameraOffsets = idlBinding.dynamicOffsets;
        // Persist the shifted matrix + bounding volume so the per-primitive
        // duplicate command (emitted below) holds stable references — the
        // `scratchIdl2DModelMatrix` is reused across nodes. The bounding
        // volume is the same model-level `_boundingSphere2D` the primary
        // command uses, translated by the identical y offset so Scene culling
        // keeps the wrapped copy (WebGL transforms the per-primitive sphere
        // by `_modelMatrix2D`; the model-level sphere is the conservative
        // match).
        if (!defined(idlHost.idlModelMatrix2D)) {
          idlHost.idlModelMatrix2D = new Matrix4();
          idlHost.idlBoundingSphere2D = new BoundingSphere();
        }
        Matrix4.clone(idlMat, idlHost.idlModelMatrix2D);
        BoundingSphere.clone(
          commandBoundingVolume,
          idlHost.idlBoundingSphere2D,
        );
        idlHost.idlBoundingSphere2D.center.y -=
          Math.sign(nodeModelMatrix[13]) * idlShiftAmount2D;
        nodeIdlModelMatrix2D = idlHost.idlModelMatrix2D;
        nodeIdlBoundingSphere2D = idlHost.idlBoundingSphere2D;
      }
    }

    // Process each primitive on this node
    for (let primIdx = 0; primIdx < prims.length; primIdx++) {
      const rp = prims[primIdx];
      const primKey = `${nodeIdx}_${primIdx}`;

      // The shared extractor returns an immutable, WeakMap-memoized base.
      // Renderer-only metadata and implicit feature-ID fields live on a
      // reusable mutable view so source conversions and descriptor copies do
      // not recur in this per-frame loop.
      const baseGeometry = extractPrimitiveGeometry(
        rp,
      ) as PrimitiveGeometry | null;
      if (!defined(baseGeometry)) {
        const stalePrimitive = cache.primitives[primKey];
        if (defined(stalePrimitive)) {
          destroyPrimitiveCacheResources(
            stalePrimitive,
            cache._cancelTextureMipGeneration,
          );
          delete cache.primitives[primKey];
        }
        if (defined(cache.geometryViews)) {
          delete cache.geometryViews[primKey];
        }
        continue;
      }
      const geometryRecord = getPrimitiveGeometryView(
        cache,
        primKey,
        baseGeometry,
      );
      const geometry = geometryRecord.view;

      // Get material from the primitive's glTF data
      const glTFPrimitive = rp.primitive || rp._primitive;
      // `FeatureIdImplicitRange` primitives have no `_FEATURE_ID_0`
      // accessor, so `extractPrimitiveGeometry` leaves `featureId0Data`
      // null. Synthesize the per-vertex array here
      // (`offset + floor(v / repeat)`) when the model's selected feature
      // ID is implicit; the existing slot-8 upload path then carries it
      // like a regular vertex attribute, and the FS lights up the same
      // `FLAG_HAS_FEATURE_ID_ATTRIBUTE` branch.
      if (!geometry.hasFeatureId0 && defined(glTFPrimitive)) {
        const implicitSource = getSelectedImplicitFeatureId(
          model as unknown as Parameters<
            typeof getSelectedImplicitFeatureId
          >[0],
          runtimeNode,
          glTFPrimitive as unknown as Parameters<
            typeof getSelectedImplicitFeatureId
          >[2],
        ) as unknown as { offset?: number; repeat?: number } | null;
        const implicitOffset = implicitSource?.offset ?? 0;
        const implicitRepeat = Math.max(1, implicitSource?.repeat ?? 1);
        const implicitChanged =
          geometryRecord.implicitFeatureIdSource !== implicitSource ||
          geometryRecord.implicitFeatureIdOffset !== implicitOffset ||
          geometryRecord.implicitFeatureIdRepeat !== implicitRepeat ||
          geometryRecord.implicitFeatureIdVertexCount !== geometry.vertexCount;
        if (implicitChanged) {
          geometryRecord.implicitFeatureIdSource = implicitSource;
          geometryRecord.implicitFeatureIdOffset = implicitOffset;
          geometryRecord.implicitFeatureIdRepeat = implicitRepeat;
          geometryRecord.implicitFeatureIdVertexCount = geometry.vertexCount;
          geometryRecord.implicitFeatureIdData = defined(implicitSource)
            ? synthesizeImplicitFeatureIdData(
                model as unknown as Parameters<
                  typeof synthesizeImplicitFeatureIdData
                >[0],
                runtimeNode,
                glTFPrimitive as unknown as Parameters<
                  typeof synthesizeImplicitFeatureIdData
                >[2],
                geometry.vertexCount,
              )
            : null;
        }
        const synthesized = geometryRecord.implicitFeatureIdData;
        if (defined(synthesized)) {
          geometry.featureId0Data = synthesized;
          geometry.hasFeatureId0 = true;
          geometry.featureId0Synthesized = true;
        }
      } else {
        geometryRecord.implicitFeatureIdSource = null;
        geometryRecord.implicitFeatureIdData = null;
      }
      // Structural metadata packing, layout resolution, and WGSL generation
      // are source-generation work. The combined immutable descriptor is
      // WeakMap-memoized by model + primitive + runtime node; this per-frame
      // path only copies references/flags onto the mutable geometry view.
      let metadataDescriptor: ModelMetadataDescriptor | undefined;
      if (defined(glTFPrimitive)) {
        metadataDescriptor = resolveWebGPUModelMetadata(
          model as unknown as Parameters<typeof resolveWebGPUModelMetadata>[0],
          glTFPrimitive as unknown as Parameters<
            typeof resolveWebGPUModelMetadata
          >[1],
          runtimeNode,
        ) as unknown as ModelMetadataDescriptor;
        if (metadataDescriptor.hasMetadata) {
          geometry.metadataData = metadataDescriptor.metadataData;
          geometry.hasMetadata = true;
        }
        if (metadataDescriptor.hasPropertyTextures) {
          geometry.propertyTextureLayout =
            metadataDescriptor.propertyTextureLayout;
          geometry.hasPropertyTextures = true;
        }
        if (metadataDescriptor.hasPropertyTables) {
          geometry.propertyTableLayout = metadataDescriptor.propertyTableLayout;
          geometry.hasPropertyTables = true;
        }
        if (defined(metadataDescriptor.metadataWGSL)) {
          geometry.metadataWGSL = metadataDescriptor.metadataWGSL;
          geometry.metadataClassHash = metadataDescriptor.metadataClassHash;
          geometry.metadataMatTransport =
            metadataDescriptor.metadataMatTransport;
        }
      }

      // Material extraction is source-generation work. The shared cache keys
      // the immutable base by runtime primitive + material identity + the two
      // geometry capabilities that affect its semantics. Async texture readers
      // remain live handles inside the base and do not invalidate it merely
      // because their image becomes ready.
      const material = glTFPrimitive?.material;
      const baseMaterialInfo = getOrCreateMaterialInfo(
        rp,
        material,
        geometry.hasColor0,
        geometry.hasNormals,
      ) as MaterialInfo;
      const effectiveAlphaMode = resolveCustomShaderAlphaMode(
        baseMaterialInfo.alphaMode,
        model,
      );

      // Source replacement/revision invalidates the immutable geometry base.
      // Material identity/capability replacement likewise rebuilds native
      // textures and pipelines exactly once. Device loss remains independent:
      // it clears native resources but can reuse both immutable CPU bases.
      const geometryAnnotationMask = getGeometryAnnotationMask(geometry);
      const cachedPrim = cache.primitives[primKey];
      if (
        defined(cachedPrim) &&
        (cachedPrim._geometryBase !== baseGeometry ||
          hasMaterialGenerationChanged(
            cachedPrim,
            baseMaterialInfo,
            effectiveAlphaMode,
          ) ||
          cachedPrim._geometryAnnotationMask !== geometryAnnotationMask ||
          cachedPrim._featureIdData !== geometry.featureId0Data ||
          cachedPrim._metadataDescriptor !== metadataDescriptor ||
          ((cachedPrim._metadataClassHash ?? 0) | 0) !==
            ((geometry.metadataClassHash ?? 0) | 0))
      ) {
        destroyPrimitiveCacheResources(
          cachedPrim,
          cache._cancelTextureMipGeneration,
        );
        delete cache.primitives[primKey];
      }

      // One mutable effective-state view belongs to exactly one native
      // primitive generation. It is never attached to a draw command. Factor
      // arrays remain the frozen arrays owned by baseMaterialInfo, so a dynamic
      // alpha override cannot alias mutable data across views or captures.
      const retainedPrim = cache.primitives[primKey];
      const matInfo = defined(retainedPrim?._materialView)
        ? retainedPrim._materialView
        : (createMaterialInfoView(baseMaterialInfo) as MaterialInfo);

      // Apply the per-update reset and customShader override before the
      // primitive cache and pipeline are built, so the forced alpha mode
      // cascades to the pipeline blend state, passClass, and draw-pass
      // selection. Resetting from the immutable authored value makes
      // TRANSLUCENT/OPAQUE -> INHERIT dynamic transitions correct without
      // mutating or rebuilding the shared base.
      applyCustomShaderTranslucency(
        matInfo,
        baseMaterialInfo,
        model,
        effectiveAlphaMode,
      );

      // Get or create cached GPU resources for this primitive
      const primCache = ensurePrimitiveCache(
        device,
        cache,
        pipelineCache,
        primKey,
        geometry,
        matInfo,
        enqueueMip,
        cache._cancelTextureMipGeneration,
      );
      primCache._geometryBase = baseGeometry;
      primCache._materialBase = baseMaterialInfo;
      primCache._materialView = matInfo;
      primCache._effectiveAlphaMode = effectiveAlphaMode;
      // Deferred texture polling needs only immutable texture-reader handles;
      // retain the base, not the mutable effective-alpha view.
      primCache.matInfo = baseMaterialInfo;
      primCache._geometryAnnotationMask = geometryAnnotationMask;
      primCache._featureIdData = geometry.featureId0Data;
      primCache._metadataDescriptor = metadataDescriptor;

      // Lazily build (and cache) the accurate-2D position buffer for this
      // primitive: reproject every vertex from model space through the 3D node
      // world matrix into the projected frame, relative to the shared
      // model-level reference. Keyed by the reference so a reference shift
      // rebuilds it, which is rare because projectTo2D locks the matrix in
      // 2D/CV. The 3D `positionBuffer` is retained untouched, so returning to
      // SCENE3D is byte-identical.
      if (project2DActive && defined(project2DNodeWorld)) {
        if (
          !defined(primCache.positionBuffer2D) ||
          primCache._project2DRefKey !== cache._project2DRefKey
        ) {
          const projected = projectPositionsTo2D(
            geometry.positionData,
            project2DNodeWorld,
            cache._project2DReference,
            frameState,
          );
          primCache.positionBuffer2D?.destroy();
          primCache.positionBuffer2D = createVertexBuffer(
            device,
            projected,
            `Prim position 2D`,
          );
          primCache._project2DRefKey = cache._project2DRefKey;
        }
      }

      // Set the pipeline cache's metadata chunk for this primitive before any
      // subsequent pipeline (re)build in this loop iteration; the refetch,
      // depth-write, pick, velocity, classification and translucent paths all
      // reuse this primCache. This is a no-op clear for non-metadata
      // primitives.
      applyPrimitiveMetadataToPipelineCache(pipelineCache, primCache);

      // Re-fetch the primary color pipeline when the scene pipeline
      // format generation has bumped since this primitive was first set
      // up. The pipelineCache was already cleared by
      // `maybeUpdateForSceneFormat` above, so the getPipeline call below
      // builds a fresh pipeline against the current
      // `_presentationFormat`, which mirrors the scene framebuffer color
      // format (rgba16float in HDR, for example). Lazy variants (pick /
      // velocity / translucent / depth-write) refresh themselves at
      // their next-use sites: they are already undefined-tagged for
      // re-fetch, and the existing `if (!defined(primCache.X))` gates
      // handle them.
      // Also re-fetch when the cache swapped a color pipeline to its
      // magenta error fallback, which async failure detection signals by
      // bumping the cache's `_errorSwapGeneration`. primCache caches the
      // pipeline reference, so without this the swap never reaches the
      // built command and the render hole persists.
      const errorSwapped =
        primCache._fetchedErrorGen !== pipelineCache._errorSwapGeneration;
      if (
        primCache._pipelineNeedsRefetch ||
        primCache.pipeline === null ||
        errorSwapped
      ) {
        // Preserve the materialDefines variant across the format-change
        // refetch.
        const md = primCache.materialDefines | 0;
        primCache.pipeline = pipelineCache.getPipeline(
          matInfo.alphaMode,
          matInfo.isDoubleSided,
          md,
        );
        if (matInfo.alphaMode === AlphaModes.BLEND) {
          primCache.depthWritePipeline = pipelineCache.getDepthWritePipeline(
            matInfo.alphaMode,
            matInfo.isDoubleSided,
            md,
          );
        }
        primCache._pipelineNeedsRefetch = false;
        primCache._fetchedErrorGen = pipelineCache._errorSwapGeneration;
      }

      // Initial standalone-model preparation starts native async pipeline
      // compilation before Model publishes its ready event. Resource
      // extraction/cache creation above is the shared preparation boundary;
      // camera/light/material uploads and command realization below remain on
      // the first renderable frame. In particular this path emits no command,
      // performs no private submission, and does not advance TAA history.
      if (pipelineWarmupOnly) {
        continue;
      }

      // Per-frame poll: any slot that fell back to a default
      // placeholder texture during the initial ensurePrimitiveCache
      // call gets re-checked here. As soon as the matching glTF
      // texture reader resolves its image source, the real GPU texture
      // is uploaded and a textureEntries rebuild is forced below so the
      // bind group picks up the new view.
      // Cheap when nothing is pending (a single Set.size check); the
      // upload cost only fires once per slot per primitive.
      const texturesUpgraded = refreshDeferredModelTextures(
        device,
        cache.resourceGeneration,
        primCache,
        matInfo,
        enqueueMip,
        cache._cancelTextureMipGeneration,
      );

      // When the primitive declares transmission and the SceneRenderer
      // has published a refraction view this frame, ensure the texture
      // bind group points at the latest view. This costs a reference
      // compare against the last-bound view; the rebuild happens only on
      // first use, or when the scene framebuffer reallocates the
      // refraction texture (a resize or HDR toggle). It also publishes
      // the per-frame "scene has transmission" flag so the
      // SceneRenderer's capture pass fires. Texture entries are tracked
      // instead of a standalone bind group.
      if (matInfo.hasTransmission) {
        context._sceneHasTransmission = true;
        const currentRefractionView = context._refractionSceneView ?? null;
        if (primCache.refractionViewBound !== currentRefractionView) {
          primCache.textureEntries = getModelTextureEntries(
            primCache,
            currentRefractionView,
            primCache.materialDefines | 0,
            getCustomShaderEntries(cache, pipelineCache),
          );
          primCache.refractionViewBound = currentRefractionView;
        }
      }
      // First-frame texture-entries build (no transmission).
      // Also rebuild when refreshDeferredModelTextures upgraded a
      // placeholder slot above — the textureViews map now points at
      // a real GPU texture but textureEntries still references the
      // stale placeholder view. Without this rebuild, the bind group
      // keeps the white fallback even after the real texture loads.
      if (!defined(primCache.textureEntries) || texturesUpgraded) {
        primCache.textureEntries = getModelTextureEntries(
          primCache,
          primCache.refractionViewBound ?? null,
          primCache.materialDefines | 0,
          getCustomShaderEntries(cache, pipelineCache),
        );
      }

      // Create the per-primitive material uniform buffer (once). The merged
      // group 1 bind group is built per-frame at the draw command emission
      // site (material UBO + texture entries + featureId entries in one BG).
      //
      // There is deliberately no per-primitive light buffer here. The light
      // block is a property of the (model, view) pair, so a per-primitive copy
      // would be byte-identical across the model and would pay its own pack
      // and upload; it rides one arena slice on group 0 instead.
      if (!defined(primCache.materialBuffer)) {
        primCache.materialBuffer = WebGPUBuffer.createUniformBuffer(
          device,
          MATERIAL_UNIFORM_SIZE,
          `Prim material`,
        );
        primCache.materialData = new Float32Array(MATERIAL_UNIFORM_SIZE / 4);
        primCache.materialUploadState = createPackedMaterialUploadState(
          primCache.materialData,
        );
      }
      // Determine if this specific primitive has skinning: the node has a skin
      // and the primitive has joints/weights attributes.
      const primHasSkinning = hasSkinning && primCache.hasSkinningAttributes;

      // Morph targets: create/update GPU resources per-primitive
      const morphWeights =
        runtimeNode.morphWeights ?? runtimeNode._morphWeights;
      const primHasMorphTargets =
        geometry.morphTargetCount > 0 &&
        defined(morphWeights) &&
        morphWeights.length > 0;
      // Track morph target buffers instead of a standalone bind group.
      // The merged group 2 bind group at the draw command emission site
      // composes them with skinning and instancing into one bind group.
      let morphDeltaBuffer = null;
      let morphWeightBuffer = null;
      // Prev-frame mirror for TAA velocity. Same swap pattern as
      // `prevPackedJointMatrices`.
      let prevMorphWeightBuffer = null;
      if (primHasMorphTargets) {
        const morphRes = ensureMorphTargetResources(
          device,
          primCache,
          geometry,
          morphWeights as unknown as Parameters<
            typeof ensureMorphTargetResources
          >[3],
          resetTemporalHistory,
        ) as MorphTargetResourcesLike | undefined;
        if (defined(morphRes)) {
          morphDeltaBuffer = morphRes.storageBuffer;
          morphWeightBuffer = morphRes.weightBuffer;
          prevMorphWeightBuffer = morphRes.weightBufferPrev;
        }
      }

      // Per-glTF-primitive pick ID allocation, delegated to
      // {@link ensurePickId} in multi-id mode (`idKey = primKey`). Each
      // glTF primitive of a model gets its own pick color so
      // `scene.pick()` can resolve back to
      // `{primitive: model, id: primKey}`. Batched/per-feature targets use the
      // separate model-wide lookup texture below and are realized by the same
      // exact pick-demand gate. The cache key `nodeIdx_primIdx` matches
      // `primKey` so generic pick IDs follow primitive identity stably across
      // re-extractions.
      const passes = frameState.passes;
      const pickDemand =
        passes?.pick === true && !isClassifier && model.allowPicking !== false;
      const modelPickId = ensurePickId(
        model as unknown as Parameters<typeof ensurePickId>[0],
        context as unknown as Parameters<typeof ensurePickId>[1],
        cache as unknown as Parameters<typeof ensurePickId>[2],
        {
          idKey: primKey,
          allowAllocate: pickDemand,
          // Fold a `detail.model` into the pick object so the
          // backend-agnostic `Scene.pickMetadata` orchestration (which reads
          // `pickedObject.detail.model.structuralMetadata` — see
          // `Scene.pickMetadata`/`Scene.pickMetadataSchema`) resolves the model's
          // structural metadata on WebGPU exactly as it does for WebGL's
          // `PickingPipelineStage.buildPickObject` (`{ primitive, detail: { model,
          // node, primitive } }`). Without this, `scene.pick` on WebGPU returns
          // `{ primitive: model }` with no `.detail.model`, so `pickMetadata` bails
          // out at the `detail?.model?.structuralMetadata` guard before reaching
          // the WebGPU metadata-pick producer. Only `model` is needed by the
          // metadata path; node/primitive are omitted (no consumer on WebGPU yet).
          detail: { model: model },
        },
      );
      const pickColor = modelPickId?.color;

      // Track per-model previousModelMatrix on the model's WebGPU cache:
      // one slot for the whole model, because every primitive shares the
      // same matrix per frame. The motion-vector output gates on
      // `frameState.taaEnabled` so static scenes do not pay the
      // per-fragment velocity cost. Capturing the matrix on the model
      // rather than the primitive avoids storing it once per primitive of
      // a multi-mesh asset.
      if (!defined(cache.prevModelMatrix)) {
        cache.prevModelMatrix = Matrix4.clone(modelMatrix);
      }
      const motionEnabled = frameState?.taaEnabled === true;

      // Primary command class. The model emits the OPAQUE-class command
      // first (passClass=0). When the model carries a
      // Cesium3DTileBatchTable and its alphaMode is OPAQUE or MASK, the
      // renderer emits a second translucent-class command (passClass=1,
      // pass=Pass.TRANSLUCENT) so per-feature styling can flip individual
      // features to translucent without pipeline state changes; see the
      // dual-command emission block below. Models whose alphaMode is
      // BLEND already land in the TRANSLUCENT pass, so their primary
      // command is the translucent-class one and no derivation is needed.
      const passClass = matInfo.alphaMode === AlphaModes.BLEND ? 1 : 0;

      // Update material uniforms: skinning and morph flags, the pick
      // color slot, TAA per-model motion, and the tile-batch passClass.
      // The per-runtime-node modelMatrix
      // (`modelMatrix * runtimeNode.computedTransform`, where
      // `computedTransform = transformToRoot × transform`) is what gets
      // passed, so the FS world-space reconstructions
      // (`material.modelMatrix * input.rteMC` in ModelPBRComplete.wgsl)
      // compose with the correct parent-chain and local transform for
      // articulated rigs.
      if (defined(preparationWork)) {
        preparationWork.materialPacks++;
      }
      const primaryMaterialUploadState =
        primCache.materialUploadState ??
        (primCache.materialUploadState = createPackedMaterialUploadState(
          primCache.materialData,
        ));
      packMaterialUniforms(
        primCache.materialData,
        primaryMaterialUploadState.currentWords,
        nodeModelMatrix,
        matInfo,
        primHasSkinning,
        primHasMorphTargets,
        pickColor,
        // Per-node previous transform.
        prevNodeModelMatrixForPack,
        motionEnabled,
        passClass,
      );

      // The split scalars ride the material UB's pad lanes (floats 38/39,
      // `_pad_end2`/`_pad_end3` in ModelPBRComplete.wgsl, which
      // packMaterialUniforms zeroes just above). They are packed
      // unconditionally, like the log-depth lanes; only the
      // `//>>ifdef MODEL_SPLIT_ENABLED` FS blocks read them.
      primCache.materialData[38] = modelSplitDirection;
      primCache.materialData[39] = modelSplitPositionPx;

      // model.color rides the material UB's reserved tail lane (floats
      // 184-187, `_pad_reserved8`) and the blend scalar rides
      // `motionFlags.w` (float 175). packMaterialUniforms zero-fills both
      // just above, so the undefined-color default stays byte-identical;
      // only the `//>>ifdef MODEL_HAS_COLOR` FS blocks read them.
      if (modelHasColor) {
        primCache.materialData[175] = modelColorBlend;
        primCache.materialData[184] = modelColor.red;
        primCache.materialData[185] = modelColor.green;
        primCache.materialData[186] = modelColor.blue;
        primCache.materialData[187] = modelColor.alpha;
      }

      // Feature ID textures and batch texture, for per-feature styling.
      // `context`, the per-model `cache`, and a `pickPassActive` hint are
      // threaded through so `ensurePerFeaturePickIds` can allocate
      // per-feature pickIds. `featureIdRes.featureIdEntries` are entries
      // (bindings 26-32) spliced into the merged group 1. `undefined` is the
      // legitimate no-feature state; `null` means a transient or
      // rebuild-required generation could not be published coherently, so this
      // primitive must emit no command until a later update succeeds.
      let featureIdEntries = null;
      const featureIdRes = ensureFeatureIdResources(
        device,
        primCache,
        model as unknown as Parameters<typeof ensureFeatureIdResources>[2],
        glTFPrimitive as unknown as Parameters<
          typeof ensureFeatureIdResources
        >[3],
        runtimeNode,
        pipelineCache,
        context,
        cache,
        pickDemand,
        encodeFeatureIdCompatibilityToken(
          geometry.hasFeatureId0,
          geometry.featureId0Synthesized,
        ),
      ) as FeatureIdResourcesLike | null | undefined;
      if (featureIdRes === null) {
        continue;
      }

      // Set instancing and feature ID flags after packMaterialUniforms.
      {
        let currentFlags = primaryMaterialUploadState.currentWords[28];
        if (hasInstancing && instanceCount > 1) {
          currentFlags |= FLAG_HAS_INSTANCING;
        }
        if (defined(featureIdRes)) {
          currentFlags |= featureIdRes.flags;
          featureIdEntries = featureIdRes.featureIdEntries;
        }
        primaryMaterialUploadState.currentWords[28] = currentFlags;
      }

      if (
        uploadPackedMaterialUniformsIfChanged(
          device,
          primCache.materialBuffer.buffer,
          primCache.materialData,
          primaryMaterialUploadState,
        )
      ) {
        if (defined(preparationWork)) {
          preparationWork.materialUploads++;
        }
      }

      // There is deliberately no per-primitive light pack, byte-compare and
      // upload here. It would run once per primitive for a block that depends
      // only on `frameState` and `model`, and its unchanged-write suppression
      // could only ever fire while the camera was perfectly still, because the
      // block's punctual positions and eye→world rotation are relative to the
      // live RTE eye. `prepareModelViewLightSlice` packs it once per model per
      // view instead, ahead of the first group-0 acquisition.

      // Variant-aware vertex buffer slots. When MODEL_HAS_TEXCOORD_1
      // is unset, the pipeline omits slot 7 (texCoord1); when
      // MODEL_HAS_FEATURE_ID_0 is unset, slot 8 (featureId0) is also
      // omitted. The buffers array must match the pipeline layout count
      // or `setVertexBuffer(N, ...)` errors with "slot larger than
      // maximum" on Edge (which caps maxVertexBuffers at 8).
      //
      // Layout permutations:
      //   - both unset   → 7 slots (positions 0-6)            ← common case
      //   - tex1 only    → 8 slots (positions 0-7, no featureId0)
      //   - feat0 only   → 8 slots (positions 0-6, 8; slot 7 = featureId0)*
      //   - both set     → 9 slots (positions 0-8)
      //
      // (*) When tex1 is unset but feat0 is set, featureId0 still has to
      // be pushed, at the same `shaderLocation = 8` per the
      // `createVertexBufferLayout` contract. WebGPU keys buffer slots
      // by their position in the `buffers` array, not by shader
      // location; the binding order here matches the array index, so
      // pushing featureId0 in 8th place (index 7) into a 7+1=8-slot
      // array is correct: it goes to GPU slot 7, which the layout
      // declares to feed `shaderLocation = 8`.
      const hasTexCoord1 =
        (primCache.materialDefines & ShaderDefine.MODEL_HAS_TEXCOORD_1) !== 0;
      const hasFeatureId0 =
        (primCache.materialDefines & ShaderDefine.MODEL_HAS_FEATURE_ID_0) !== 0;
      // Slot 9 (metadata scalar) is present only on metadata models. The
      // vertexBuffers array must match the pipeline layout's slot count
      // exactly or `setVertexBuffer` errors.
      const hasMetadata =
        (primCache.materialDefines & ShaderDefine.MODEL_HAS_METADATA) !== 0;
      // Bind the reprojected accurate-2D position buffer when the model is
      // projectTo2D-active and the buffer has been built; otherwise the
      // untouched 3D position buffer, which keeps the off case
      // byte-identical.
      const positionBuffer0 =
        project2DActive && defined(primCache.positionBuffer2D)
          ? primCache.positionBuffer2D
          : primCache.positionBuffer;
      const vertexBuffers = [
        positionBuffer0,
        primCache.normalBuffer || pipelineCache.defaultNormalBuffer,
        primCache.tangentBuffer || pipelineCache.defaultTangentBuffer,
        primCache.uvBuffer || pipelineCache.defaultUVBuffer,
        primCache.colorBuffer || pipelineCache.defaultColorBuffer,
        primCache.jointsBuffer || pipelineCache.defaultJointsBuffer,
        primCache.weightsBuffer || pipelineCache.defaultWeightsBuffer,
      ];
      if (hasTexCoord1) {
        vertexBuffers.push(
          primCache.uv1Buffer ||
            primCache.uvBuffer ||
            pipelineCache.defaultUVBuffer,
        );
      }
      if (hasFeatureId0) {
        vertexBuffers.push(
          primCache.featureIdBuffer || pipelineCache.defaultFeatureIdBuffer,
        );
      }
      // Metadata scalar at slot 9. Pushed last so the array index
      // matches the layout's final buffer slot. The
      // `createVertexBufferLayout(... hasMetadata)` declares
      // `shaderLocation = 9` for this slot regardless of the array
      // position (WebGPU keys slots by array index, not shaderLocation),
      // and the renderer keeps the push order in lockstep with the
      // layout's conditional appends. Falls back to the default
      // single-element feature-ID buffer (a 1-vertex f32) only as a
      // never-reached guard — the presence gate guarantees
      // `_metadataBuffer` exists when this bit is set.
      if (hasMetadata) {
        vertexBuffers.push(
          primCache._metadataBuffer || pipelineCache.defaultFeatureIdBuffer,
        );
      }

      // Use model.opaquePass to get the correct pass:
      //   - Pass.CESIUM_3D_TILE for 3D Tiles content (set by Model3DTileContent)
      //   - Pass.OPAQUE for standalone models
      // Alpha blend primitives override to TRANSLUCENT.
      // When `model.classificationType` is set, the model becomes a
      // classification volume: the command routes into the appropriate
      // classifier pass and uses the depth-sample classifier pipeline
      // instead of the lit PBR pipeline. Mirrors WebGL's
      // `ClassificationModelDrawCommand` pass routing
      // (`Source/Scene/Model/ClassificationModelDrawCommand.js`).
      // `classificationType: BOTH` emits two commands per primitive, one
      // for TERRAIN and one for 3D Tile, rather than collapsing to a
      // single 3D Tile pass. The non-classifier path emits a single
      // command. Both paths run through the same `passes` loop below.
      //
      // Resolve the model's EdgeDisplayMode for this edge-bearing
      // primitive. Mirrors WebGL's `ModelDrawCommand.pushCommands` /
      // `pushEdgeCommands`:
      //   - SURFACES_ONLY (default): surface renders, edges suppressed.
      //   - SURFACES_AND_EDGES: surface renders, edges go to the MRT
      //     (`CESIUM_3D_TILE_EDGES`) for the composite pass.
      //   - EDGES_ONLY: surface suppressed for edge-bearing primitives,
      //     edges go to `CESIUM_3D_TILE_EDGES_DIRECT`, which renders
      //     straight onto the scene framebuffer as a CAD wireframe.
      // WebGL's `_needsEdgeCommands` means "this primitive actually
      // produced edge geometry": it gates on
      // `defined(renderResources.edgeGeometry)`, not merely on the
      // extension's presence, so a primitive that declares
      // `EXT_mesh_primitive_edge_visibility` but yields no extractable
      // edges keeps its surface. The same rule holds here: the edge
      // emitter below sets `primCache.edgeResources = false` — a sentinel
      // distinct from `undefined`, which means "not yet checked" — once it
      // confirms a primitive has no edges. Suppress the surface only when
      // edges are present or not yet determined (`!== false`), so that on
      // the steady-state frame after the first, a degenerate edge-less
      // primitive falls back to rendering its surface exactly like WebGL.
      // Classifiers never run the edge stage, so the suppression skips
      // them.
      const edgeDisplayMode =
        model.edgeDisplayMode ?? EdgeDisplayMode.SURFACES_ONLY;
      const primitiveHasEdges =
        defined(glTFPrimitive?.edgeVisibility) &&
        primCache.edgeResources !== false;
      const suppressSurfaceForEdgesOnly =
        !isClassifier &&
        primitiveHasEdges &&
        edgeDisplayMode === EdgeDisplayMode.EDGES_ONLY;

      const drawPasses: number[] = [];
      if (isClassifier) {
        const classType = model.classificationType;
        if (classType === 0 /* TERRAIN */ || classType === 2 /* BOTH */) {
          drawPasses.push(Pass.TERRAIN_CLASSIFICATION);
        }
        if (
          classType === 1 /* CESIUM_3D_TILE */ ||
          classType === 2 /* BOTH */
        ) {
          drawPasses.push(Pass.CESIUM_3D_TILE_CLASSIFICATION);
        }
      } else {
        drawPasses.push(
          matInfo.alphaMode === AlphaModes.BLEND
            ? Pass.TRANSLUCENT
            : model.opaquePass,
        );
      }

      // Forward the source JS-side renderState so the
      // `applyPerEncoderState` hook fires per-draw stencilRef /
      // blendConstant / viewport / scissor. Model primitives set distinct
      // renderStates for silhouette, shadow, backface and classification
      // variants in `ModelDrawCommand.js`; forwarding the base-color
      // renderState covers the primary draw. Derived-variant coverage
      // (silhouette / shadow-receive / depth-fail) is still open in the
      // `selectCommandVariant` dispatcher: once populators exist they
      // will pull renderState from their corresponding derived
      // ModelDrawCommand slot.
      // A native model feature renderer receives the same shared
      // pipeline-stage semantics through the backend-neutral descriptor and
      // does not realize an unused WebGL ShaderProgram/VertexArray/DrawCommand.
      // The fallback covers a model built without that descriptor path, and
      // isolated renderer specs.
      const modelRenderState =
        rp.backendNeutralDescriptor?.renderState ??
        rp.drawCommand?._command?.renderState;

      // Four merged bind groups. `materialDefines` selects the per-variant
      // materialBGL, and the memoized IBL entries keep a stable array identity
      // while the five resolved IBL identities are unchanged, so the group-1
      // cache below keys on one array reference.
      const iblEntries = getOrCreateModelIBLEntries(
        cache,
        model,
        pipelineCache,
        frameState,
      );
      const mergedMaterialBG = getOrCreateMergedMaterialBindGroup(
        primCache,
        MERGED_MATERIAL_SLOT_PRIMARY,
        device,
        pipelineCache,
        primCache.materialBuffer,
        primCache.textureEntries,
        featureIdEntries,
        iblEntries,
        primCache.materialDefines | 0,
        frameState,
      );
      const mergedInstanceBG = getOrCreateMergedInstanceBindGroup(
        primCache,
        device,
        pipelineCache,
        nodeJointBuffer,
        morphDeltaBuffer,
        morphWeightBuffer,
        instanceBuffer,
        nodePrevJointBuffer,
        prevMorphWeightBuffer,
        // Static GPU instancing, the only case currently produced,
        // aliases the current buffer for a zero velocity contribution.
        // Animated instancing would give the node cache a separate
        // `prevInstancingBuffer`.
        instanceBuffer,
      );

      // Route through the classification pipeline when the model is a
      // classifier. Same vertex stage, bind groups, vertex buffers and
      // index buffer; only the fragment entry differs, sampling globe
      // depth, discarding on sky, and emitting `material.baseColorFactor`.
      // When the silhouette is active, the base draw swaps to the
      // stencil-write variant, matching WebGL
      // `deriveSilhouetteModelCommand`: same shading, stencil ALWAYS and
      // zPass REPLACE stamp `model._silhouetteId % 255`, and invisible
      // models zero the colour writeMask. The derived colour command is
      // built after the primary push below. hasSilhouette() excludes
      // classifiers, so the two branches never coincide.
      if (modelHasSilhouette && !defined(primCache.silhouettePipeline)) {
        primCache.silhouettePipeline = pipelineCache.getSilhouetteModelPipeline(
          matInfo.alphaMode,
          matInfo.isDoubleSided,
          primCache.materialDefines | 0,
          model.isInvisible(),
        );
      }
      const activePipeline = isClassifier
        ? pipelineCache.getClassificationPipeline(
            matInfo.alphaMode,
            matInfo.isDoubleSided,
            // Preserve the materialDefines variant for the
            // classification pipeline so it pairs with the matching
            // per-variant materialBGL the bind group above was
            // constructed against.
            primCache.materialDefines | 0,
          )
        : modelHasSilhouette
          ? primCache.silhouettePipeline
          : primCache.pipeline;

      // Ready gate. The on-screen color pipeline (`primCache.pipeline`) is
      // compiled via `createRenderPipelineAsync` and is null while the variant
      // is still cooking. Skip this primitive's color draw for the cooking
      // frame; a null pipeline must never be bound, since `WebGPUDrawCommand`
      // requires one and a null `setPipeline` is a validation error. A demanded
      // pick may still use its synchronous pipeline after the shared draw
      // resources are prepared below. The per-frame
      // refetch guard above re-polls `primCache.pipeline`, so the draw appears
      // within one frame of the async compile landing, matching the globe's
      // `resolveGlobePipelineEntry` skip-a-frame behavior. The classifier and
      // silhouette paths build their pipelines synchronously, so only the
      // normal color path can be null here.
      if (!defined(activePipeline)) {
        //>>includeStart('debug', pragmas.debug);
        recordModelPickReadyGateSkip();
        //>>includeEnd('debug');
        if (!pickDemand || !defined(pickColor) || suppressSurfaceForEdgesOnly) {
          continue;
        }
      }

      // Prepare the exact RTE camera block at the first command that consumes
      // it. Identity nodes share one model-level block per update; transformed
      // nodes own one node block.
      if (!defined(nodeCameraBG)) {
        // Realize this model's single light block at the first command that
        // will bind it, mirroring the camera's lazy realization. Both branches
        // below pair their camera slice with this exact slice.
        if (!defined(modelLightSlice)) {
          modelLightSlice =
            prepareModelViewLightSlice(
              device,
              frameState,
              cache,
              model,
              preparationWork,
            ) ?? undefined;
        }
        if (!defined(modelLightSlice)) {
          // Dead-device degradation, per `resolveModelCameraArenaOwner`: skip
          // this primitive's draw. Nothing can render on a dead device, and
          // the arena helpers stay loud for every non-lifecycle null.
          continue;
        }
        if (transformIsIdentity) {
          if (!rootCameraPreparedThisFrame) {
            if (!defined(cache.cameraData)) {
              cache.cameraData = new Float32Array(CAMERA_UNIFORM_SIZE / 4);
            }
            if (defined(preparationWork)) {
              preparationWork.cameraPacks++;
            }
            // `prevNodeModelMatrixForPack` resolves to the model-level
            // `cache.prevModelMatrix` on this branch, which is the previous
            // frame's twin of the `modelMatrix` packed alongside it, so the
            // previous camera pair mirrors the current one exactly.
            packCameraUniforms(
              cache.cameraData,
              frameState,
              modelMatrix,
              prevNodeModelMatrixForPack,
            );
            if (projectTo2DActive) {
              // Restore the 3D-frame normal matrix so diffuse lighting keeps
              // the model's world orientation (translate(reference) has none).
              overrideProject2DNormalMatrix(
                cache.cameraData,
                frameState,
                model._sceneGraph._computedModelMatrix,
              );
            }
            if (defined(preparationWork)) {
              preparationWork.cameraWrites++;
            }
            // One arena slice per model per update, rather than one persistent
            // buffer plus one `queue.writeBuffer` per frame. The staged bytes
            // reach the queue in the ring's single per-page flush, which the
            // context runs before the frame is submitted.
            rootCameraBinding =
              acquireModelCameraBinding(
                device,
                frameState,
                pipelineCache,
                cache.cameraData,
                "Model camera",
                modelLightSlice,
              ) ?? undefined;
            if (!defined(rootCameraBinding)) {
              // Dead-device skip. Deliberately not marked prepared, so a
              // later primitive re-attempts instead of binding undefined.
              continue;
            }
            rootCameraPreparedThisFrame = true;
          }
          nodeCameraBG = rootCameraBinding!.bindGroup;
          nodeCameraOffsets = rootCameraBinding!.dynamicOffsets;
        } else {
          const nc = cache.nodes[nodeIdx];
          if (!defined(nc.cameraData)) {
            nc.cameraData = new Float32Array(CAMERA_UNIFORM_SIZE / 4);
          }
          if (defined(preparationWork)) {
            preparationWork.cameraPacks++;
          }
          // `prevNodeModelMatrixForPack` resolves to this node's own
          // `prevNodeModelMatrix` on this branch, the previous frame's twin of
          // the `nodeModelMatrix` packed alongside it, so an articulation that
          // moved between frames keeps its model-motion half of the velocity.
          packCameraUniforms(
            nc.cameraData,
            frameState,
            nodeModelMatrix,
            prevNodeModelMatrixForPack,
          );
          if (defined(preparationWork)) {
            preparationWork.cameraWrites++;
          }
          const nodeBinding = acquireModelCameraBinding(
            device,
            frameState,
            pipelineCache,
            nc.cameraData,
            `Model camera node[${nodeIdx}]`,
            modelLightSlice,
          );
          if (nodeBinding === null) {
            // Dead-device skip, same posture as the identity branch above.
            continue;
          }
          nodeCameraBG = nodeBinding.bindGroup;
          nodeCameraOffsets = nodeBinding.dynamicOffsets;
        }
      }

      // A pending color pipeline does not block a demanded pick: pick variants
      // are created synchronously and consume the same prepared geometry and
      // bind groups. The ordinary pick command is the top-level carrier so the
      // dispatcher can submit it directly without a duplicate ordinary-pick
      // derivative. Color-only command construction remains deferred until the
      // asynchronous pipeline resolves.
      if (!defined(activePipeline)) {
        if (!defined(primCache.pickPipeline)) {
          primCache.pickPipeline = pipelineCache.getPickPipeline(
            matInfo.alphaMode,
            matInfo.isDoubleSided,
            primCache.materialDefines | 0,
          );
        }
        const pendingPrimaryPass = drawPasses[0];
        const pendingSharedPickDrawArgs = {
          bindGroups: [
            nodeCameraBG,
            mergedMaterialBG,
            mergedInstanceBG,
            cache.effectsBG,
          ],
          bindGroupDynamicOffsets: [
            nodeCameraOffsets,
            undefined,
            undefined,
            undefined,
          ],
          vertexBuffers: vertexBuffers,
          indexBuffer: primCache.indexBuffer || undefined,
          indexCount: primCache.indexCount || 0,
          indexFormat: primCache.indexFormat || "uint16",
          vertexCount: primCache.vertexCount || 0,
          instanceCount: instanceCount,
          pass: pendingPrimaryPass,
          owner: model,
          boundingVolume: commandBoundingVolume,
          modelMatrix: modelMatrix,
          cull: model._cull ?? true,
          renderState: modelRenderState,
          pickOnly: true,
          ...nonColorShadowFlags,
        };
        const pendingPickCommand: ModelDrawCommand = new WebGPUDrawCommand({
          ...pendingSharedPickDrawArgs,
          pipeline: primCache.pickPipeline,
        });

        if (frameState?.passes?.snap === true) {
          if (!defined(primCache.snapPipeline)) {
            primCache.snapPipeline = pipelineCache.getSnapPipeline(
              matInfo.alphaMode,
              matInfo.isDoubleSided,
              primCache.materialDefines | 0,
            );
          }
          const pendingSnapCommand = new WebGPUDrawCommand({
            ...pendingSharedPickDrawArgs,
            pipeline: primCache.snapPipeline,
          });
          attachSnapToColorCommand(pendingPickCommand, pendingSnapCommand);
        }

        const pendingScene = frameState?.scene;
        if (pendingScene?._webgpuPickHoverEnabled === true) {
          if (!defined(primCache.pickHoverPipeline)) {
            primCache.pickHoverPipeline = pipelineCache.getPickHoverPipeline(
              matInfo.alphaMode,
              matInfo.isDoubleSided,
              primCache.materialDefines | 0,
            );
          }
          const pendingHoverCommand = new WebGPUDrawCommand({
            ...pendingSharedPickDrawArgs,
            pipeline: primCache.pickHoverPipeline,
          });
          attachPickVariantsToColorCommand(pendingPickCommand, {
            hoverPick: pendingHoverCommand,
          });
        }

        if (pendingScene?._webgpuPickPreciseEnabled === true) {
          if (!defined(primCache.pickPrecisePass1Pipeline)) {
            primCache.pickPrecisePass1Pipeline =
              pipelineCache.getPickPrecisePass1Pipeline(
                matInfo.alphaMode,
                matInfo.isDoubleSided,
                primCache.materialDefines | 0,
              );
          }
          if (
            matInfo.alphaMode === AlphaModes.BLEND &&
            !defined(primCache.pickPrecisePass2Pipeline)
          ) {
            primCache.pickPrecisePass2Pipeline =
              pipelineCache.getPickPrecisePass2Pipeline(
                matInfo.alphaMode,
                matInfo.isDoubleSided,
                primCache.materialDefines | 0,
              );
          }
          const pendingPreciseRenderState = {
            ...modelRenderState,
            stencilTest: { reference: 1 },
          };
          const pendingPrecisePass1Command = new WebGPUDrawCommand({
            ...pendingSharedPickDrawArgs,
            pipeline: primCache.pickPrecisePass1Pipeline,
            renderState: pendingPreciseRenderState,
          });
          const pendingPrecisePass2Command = defined(
            primCache.pickPrecisePass2Pipeline,
          )
            ? new WebGPUDrawCommand({
                ...pendingSharedPickDrawArgs,
                pipeline: primCache.pickPrecisePass2Pipeline,
                renderState: pendingPreciseRenderState,
              })
            : undefined;
          attachPickVariantsToColorCommand(pendingPickCommand, {
            precisePass1: pendingPrecisePass1Command,
            precisePass2: pendingPrecisePass2Command,
          });
        }

        let pendingMetadataAttached = false;
        const pendingPickedMetadataInfo = frameState.pickedMetadataInfo;
        const pendingPrimitiveHasMetadata =
          (primCache.materialDefines &
            (ShaderDefine.MODEL_HAS_METADATA |
              ShaderDefine.MODEL_HAS_PROPERTY_TEXTURES |
              ShaderDefine.MODEL_HAS_PROPERTY_TABLES)) !==
          0;
        if (
          frameState.pickingMetadata === true &&
          defined(pendingPickedMetadataInfo) &&
          pendingPrimitiveHasMetadata &&
          defined(glTFPrimitive) &&
          defined(primCache._metadataWGSL)
        ) {
          const pendingPickWGSL = generateMetadataPickWGSL(
            model as unknown as Parameters<typeof generateMetadataPickWGSL>[0],
            glTFPrimitive,
            pendingPickedMetadataInfo.propertyName,
            runtimeNode,
          );
          if (defined(pendingPickWGSL)) {
            pipelineCache.setMetadataPickWGSL(
              pendingPickWGSL.wgsl,
              pendingPickWGSL.classHash,
            );
            const pendingMetadataPipeline =
              pipelineCache.getPickMetadataPipeline(
                matInfo.alphaMode,
                matInfo.isDoubleSided,
                primCache.materialDefines | 0,
              );
            const pendingMetadataCommand = new WebGPUDrawCommand({
              ...pendingSharedPickDrawArgs,
              pipeline: pendingMetadataPipeline,
            });
            attachPickMetadataToColorCommand(
              pendingPickCommand,
              pendingMetadataCommand,
            );
            pendingMetadataAttached = true;
          }
        }

        // A metadata pass must not admit an ordinary carrier when this
        // primitive cannot provide the requested metadata derivative.
        if (frameState.pickingMetadata === true && !pendingMetadataAttached) {
          continue;
        }

        frameState.commandList.push(pendingPickCommand);
        //>>includeStart('debug', pragmas.debug);
        recordModelPickCommandEmitted();
        //>>includeEnd('debug');
        continue;
      }

      // The stencil-write pipeline needs the model's stencil reference
      // set per-draw (`applyPerEncoderState`
      // reads `renderState.stencilTest.reference` →
      // `setStencilReference`). Shallow-merge over the forwarded WebGL
      // renderState so its other dynamic state (viewport / scissor /
      // blend constant) is preserved.
      const activeRenderState = modelHasSilhouette
        ? {
            ...(modelRenderState ?? {}),
            stencilTest: { reference: silhouetteStencilRef },
          }
        : modelRenderState;

      // `passes[0]` is the primary pass. The non-classifier path always
      // has length 1, so the pick, velocity, dual, translucent and edge
      // code below operates on `webgpuCmd`, the primary command. The
      // classifier path may have length 2 for BOTH; the second command is
      // built from the same args after the primary push and goes straight
      // onto the commandList without pick or velocity attachments,
      // because a classifier neither picks nor emits velocity.
      const primaryPass = drawPasses[0];
      const webgpuCmdArgs = {
        pipeline: activePipeline,
        bindGroups: [
          nodeCameraBG, // group 0 — per-runtime-node when computedTransform != I
          mergedMaterialBG, // group 1 (material + light + textures + featureId)
          mergedInstanceBG, // group 2 (skinning + morph + instancing)
          cache.effectsBG, // group 3
        ],
        // Group 0 is a dynamic-offset layout; groups 1-3 are not.
        bindGroupDynamicOffsets: [
          nodeCameraOffsets,
          undefined,
          undefined,
          undefined,
        ],
        vertexBuffers: vertexBuffers,
        indexBuffer: primCache.indexBuffer || undefined,
        indexCount: primCache.indexCount || 0,
        indexFormat: primCache.indexFormat || "uint16",
        vertexCount: primCache.vertexCount || 0,
        instanceCount: instanceCount,
        pass: primaryPass,
        owner: model,
        boundingVolume: commandBoundingVolume,
        modelMatrix: modelMatrix,
        cull: model._cull ?? true,
        renderState: activeRenderState,
        // A transmissive surface samples the scene behind it. The frustum
        // loop draws a Pass.OPAQUE command that sets this after a capture of
        // that scene; other passes keep their own order.
        isTransmissive: matInfo.hasTransmission === true && !isClassifier,
        ...colorShadowFlags,
        // Depth-write variant pipeline for BLEND primitives. Only
        // consumed when the command's
        // `depthForTranslucentClassification` flag is set (forwarded by
        // `Cesium3DTile.update` for translucent tile content). Undefined
        // for OPAQUE/MASK because they already write depth.
        classificationDepthPipeline: primCache.depthWritePipeline,
      };
      const webgpuCmd: ModelDrawCommand = new WebGPUDrawCommand(webgpuCmdArgs);

      // OIT reachability for a natively-translucent (BLEND alphaMode) model
      // primary command. Attach the OIT variant inputs so
      // `executeTranslucentPass` auto-builds the MRT accumulation pipeline
      // under the containment gate. Classifiers are skipped because they draw
      // via globe depth rather than as a reflective or translucent surface, and
      // silhouetted models are skipped because the silhouette OIT body wash is
      // not implemented. The command is only reached once `activePipeline` is
      // ready, since the async ready gate above continues otherwise, and the
      // OIT variant is built synchronously on demand in the translucent pass,
      // so it never renders during pipeline warmup. It is inert when the gate
      // is off, leaving that path byte-identical.
      if (
        primaryPass === Pass.TRANSLUCENT &&
        !isClassifier &&
        !modelHasSilhouette
      ) {
        const oit = pipelineCache.getOITColorConfig(
          matInfo.alphaMode,
          matInfo.isDoubleSided,
          primCache.materialDefines | 0,
        );
        if (oit) {
          webgpuCmd._shaderCode = oit.shaderCode;
          webgpuCmd._pipelineConfig = oit.pipelineConfig;
        }
      }

      // Collect this primitive's camera-independent draw resources so the
      // env-map capture pass can replay it per cube face. Skips:
      //   - classifiers (`isClassifier`): they draw via globe-depth sampling,
      //     not as reflective surfaces.
      //   - edge-only suppressed surfaces (`suppressSurfaceForEdgesOnly`): the
      //     surface command exists only to seed edges, not to be reflected.
      //   - translucent (BLEND) primitives: the capture pipeline is opaque,
      //     with no blend state, and writes depth, so a translucent surface
      //     captured opaquely would write a wrong, fully-opaque reflection and
      //     occlude geometry behind it. Reflecting translucency correctly needs
      //     a blended capture variant, which does not exist.
      if (
        captureRecords !== null &&
        !isClassifier &&
        !suppressSurfaceForEdgesOnly &&
        matInfo.alphaMode !== AlphaModes.BLEND
      ) {
        captureRecords.push({
          alphaMode: matInfo.alphaMode,
          doubleSided: matInfo.isDoubleSided,
          materialDefines: primCache.materialDefines | 0,
          // Capture replay builds its pipeline next frame from the record
          // alone, so both halves of the topology axis travel with it. A
          // strip record without its index format would build an invalid
          // pipeline.
          topology: primCache.topology,
          stripIndexFormat: primCache.stripIndexFormat,
          // Carry the generated metadata chunk and class hash so the capture
          // replay (`getOrCreateModelCaptureCommands`) can prepend the same
          // `struct Metadata` before building the capture pipeline. Otherwise
          // a metadata model in the env-capture set would compile a
          // MODEL_HAS_METADATA module with no `initializeMetadata` declared.
          // Undefined for non-metadata primitives, where the capture build
          // clears it.
          metadataWGSL: primCache._metadataWGSL,
          metadataClassHash: primCache._metadataClassHash | 0,
          // The capture replay must rebuild its pipeline with the same
          // widened-transport variant.
          metadataMatTransport: primCache._metadataMatTransport === true,
          materialBuffer: primCache.materialBuffer,
          // No light buffer travels with the record: the replay packs its own
          // face-view light block, which it must, because the block is
          // relative to the face eye.
          textureEntries: primCache.textureEntries,
          featureIdEntries,
          mergedInstanceBG,
          effectsBG: cache.effectsBG,
          vertexBuffers,
          indexBuffer: primCache.indexBuffer || undefined,
          indexCount: primCache.indexCount || 0,
          indexFormat: primCache.indexFormat || "uint16",
          vertexCount: primCache.vertexCount || 0,
          instanceCount,
          // The model-matrix this primitive's camera UB was packed against
          // (model-level, or per-runtime-node when computedTransform != I).
          // The clone is required: for non-identity nodes `nodeModelMatrix`
          // aliases the shared `scratchNodeModelMatrix`, which the next node
          // iteration overwrites, and capture runs the following frame from
          // last frame's published refs, so a live reference would be stale.
          nodeModelMatrix: Matrix4.clone(nodeModelMatrix),
        });
      }

      // Shadow cast tagging.
      //
      // Three variants cover the model path:
      //
      //   primHasSkinning          → `modelSkinned`
      //       Binding 1 = root-shared or per-node modelMatrix UB
      //       Binding 2 = joint matrices storage buffer (same buffer
      //       the color pass binds at @group(3))
      //       VBs pulled from slots 0/5/6 of the command's full
      //       7-buffer layout (pos, joints0, weights0).
      //
      //   instanceCount === 1      → `modelP12`
      //       Single-instance non-skinned case. Binding 1 = root/node UB.
      //
      //   instanceCount > 1        → `modelInstancedSB`
      //       GPU-instanced non-skinned case. Binding 1 = root/node UB,
      //       Binding 2 = per-instance transforms storage buffer
      //       (same buffer the color pass binds at @group(5)).
      //
      // Skinning + instancing together is uncommon (animated crowds) and not
      // covered by a combined variant yet. It fails closed below rather than
      // selecting a shader that casts undeformed or uninstanced geometry.
      if (shadowCastingActive && !suppressSurfaceForEdgesOnly) {
        const nodeCache = cache.nodes[nodeIdx];
        const shadowCastLayout = getModelShadowCastLayout(
          primHasSkinning,
          instanceCount,
          defined(nodeCache?.jointBuffer),
          defined(nodeCache?.instancingBuffer),
        );
        if (!defined(shadowCastLayout)) {
          // Never leave castShadows=true without a complete explicit model
          // variant. The stride fallback would reinterpret model-space P12 as
          // RTE/world-space data and corrupt the shadow map.
          webgpuCmd.castShadows = false;
          oneTimeWarning(
            "WebGPUModel.shadowCastUnsupportedLayout",
            "A WebGPU model shadow caster has an unsupported or incomplete " +
              "skinning/instancing resource layout. Shadow casting is disabled " +
              "for that command until a matching native cast variant exists. " +
              "Track NEW-WEBGPU-MODEL-SKINNED-INSTANCED-SHADOW.",
          );
        } else {
          if (!nodeShadowCastUniformReady) {
            if (transformIsIdentity) {
              if (!rootShadowCastUniformReady) {
                rootShadowCastModelUB = updateModelShadowCastUniform(
                  device,
                  cache,
                  nodeModelMatrix,
                  "Model shadow cast UB",
                  shadowCameraPositionWC,
                  cache.cameraData,
                );
                rootShadowCastUniformReady = true;
              }
              nodeShadowCastModelUB = rootShadowCastModelUB;
            } else {
              nodeShadowCastModelUB = updateModelShadowCastUniform(
                device,
                cache.nodes[nodeIdx],
                nodeModelMatrix,
                `Model shadow cast UB node[${nodeIdx}]`,
                shadowCameraPositionWC,
                cache.nodes[nodeIdx].cameraData,
              );
            }
            nodeShadowCastUniformReady = true;
          }

          webgpuCmd._shadowCastBindGroupCacheHost =
            primCache._shadowCastBindGroupCacheHost ??
            (primCache._shadowCastBindGroupCacheHost = {});
          webgpuCmd._shadowCastLayout = shadowCastLayout;
          // The shadow caster rasterizes the same realized topology as the
          // color pass. Both halves travel together so a strip caster gets its
          // own pipeline per index format instead of aliasing.
          webgpuCmd._shadowCastTopology = primCache.topology;
          webgpuCmd._shadowCastStripIndexFormat = primCache.stripIndexFormat;
          webgpuCmd._shadowCastModelUB = nodeShadowCastModelUB;
          if (shadowCastLayout === "modelSkinned") {
            webgpuCmd._shadowCastJointMatricesSB = nodeCache.jointBuffer;
          } else if (shadowCastLayout === "modelInstancedSB") {
            webgpuCmd._shadowCastInstancingSB = nodeCache.instancingBuffer;
          }
        }
      }

      // Pick command. Same layout, vertex stage, vertex buffers, bind
      // groups, and index buffer as the color command; only the pipeline
      // differs, with a pick fragment entry, no blend, and depth write
      // forced on. Wired onto the color command's
      // `derivedCommands.picking.pickCommand` so the dispatcher
      // (`selectCommandVariant` in `WebGPUSceneRenderer.ts`) routes here
      // during pick passes. Only materialized on exact pick demand with a pick
      // ID. Ordinary color, offscreen, and update-only frames do not allocate
      // pick resources, so `pickColor` can be undefined here.
      // Classifiers do not pick. WebGL's
      // `ClassificationModelDrawCommand` allocates no pick command
      // either; a classifier draws into the TERRAIN or 3D-Tile pass on
      // the scene framebuffer, not the pick FBO.
      if (pickDemand && pickColor && !isClassifier) {
        if (!defined(primCache.pickPipeline)) {
          primCache.pickPipeline = pipelineCache.getPickPipeline(
            matInfo.alphaMode,
            matInfo.isDoubleSided,
            // The pick pipeline must use the same per-variant pipeline
            // layout as the color pipeline so it pairs with the same
            // merged group-1 bind group at draw time.
            primCache.materialDefines | 0,
          );
        }
        // Shared draw args reused across all pick variants (default,
        // hover, precise pass 1, precise pass 2). Only the pipeline
        // differs between them; same vertex buffers, bind groups, and
        // index buffer apply to every variant.
        const sharedPickDrawArgs = {
          bindGroups: [
            nodeCameraBG, // per-runtime-node camera bind group
            mergedMaterialBG,
            mergedInstanceBG,
            cache.effectsBG,
          ],
          // Pick renders the same view as the color command, so it binds the
          // same group-0 slice.
          bindGroupDynamicOffsets: webgpuCmdArgs.bindGroupDynamicOffsets,
          vertexBuffers: vertexBuffers,
          indexBuffer: primCache.indexBuffer || undefined,
          indexCount: primCache.indexCount || 0,
          indexFormat: primCache.indexFormat || "uint16",
          vertexCount: primCache.vertexCount || 0,
          instanceCount: instanceCount,
          pass: primaryPass,
          owner: model,
          boundingVolume: commandBoundingVolume,
          modelMatrix: modelMatrix,
          cull: model._cull ?? true,
          renderState: modelRenderState,
          pickOnly: true,
          ...nonColorShadowFlags,
        };
        const pickCmd = new WebGPUDrawCommand({
          ...sharedPickDrawArgs,
          pipeline: primCache.pickPipeline,
        });
        attachPickToColorCommand(webgpuCmd, pickCmd);
        //>>includeStart('debug', pragmas.debug);
        recordModelPickCommandEmitted();
        //>>includeEnd('debug');

        // Snapping-pass variant. Same draw args as every pick variant, with
        // only the pipeline differing, so the snap draw rasterizes exactly the
        // geometry the pick draw does; the pipeline swaps the fragment entry
        // to `fragmentSnapMain` and the color target to the RGBA32F
        // snap-payload format.
        //
        // Materialize the derived draw only for the current snap mini-frame.
        // `pickBegin` sets `passes.snap` before updating model commands, so the
        // first snap remains synchronous on the command-production side. The
        // context's ever-used diagnostic latch must not make every later color
        // frame allocate a snap command after a single earlier Scene.snap call.
        if (frameState?.passes?.snap === true) {
          if (!defined(primCache.snapPipeline)) {
            primCache.snapPipeline = pipelineCache.getSnapPipeline(
              matInfo.alphaMode,
              matInfo.isDoubleSided,
              primCache.materialDefines | 0,
            );
          }
          const snapCmd = new WebGPUDrawCommand({
            ...sharedPickDrawArgs,
            pipeline: primCache.snapPipeline,
          });
          attachSnapToColorCommand(webgpuCmd, snapCmd);
        }

        // Hover pick variant. The pipeline is built lazily on the first
        // frame the scene requests hover-mode pick. For BLEND alphaMode
        // it is built unconditionally here so the cost is one pipeline
        // allocation paid up front; for OPAQUE/MASK the factory delegates
        // to the regular pick pipeline, so the lookup is a cache hit and
        // no extra allocation happens.
        //
        // Scene flag `_webgpuPickHoverEnabled` is set to true the first
        // time `Scene.pickHoverAsync` is called on the scene; once
        // enabled it stays on for the scene's lifetime (the WGSL
        // module cache dedupes the dither variant across all model
        // instances on the device, so the marginal cost is the FS
        // entry compile + per-(alphaMode, doubleSided, materialDefines)
        // pipeline alloc).
        const scene = frameState?.scene;
        const wantHover = scene?._webgpuPickHoverEnabled === true;
        if (wantHover) {
          if (!defined(primCache.pickHoverPipeline)) {
            primCache.pickHoverPipeline = pipelineCache.getPickHoverPipeline(
              matInfo.alphaMode,
              matInfo.isDoubleSided,
              primCache.materialDefines | 0,
            );
          }
          const pickHoverCmd = new WebGPUDrawCommand({
            ...sharedPickDrawArgs,
            pipeline: primCache.pickHoverPipeline,
          });
          attachPickVariantsToColorCommand(webgpuCmd, {
            hoverPick: pickHoverCmd,
          });
        }

        // Precise pick variant. For OPAQUE/MASK, pass 1 is the regular
        // pick pipeline, because the factory delegates, and pass 2 is
        // null; the dispatcher handles the null fall-through by skipping
        // pass 2. For BLEND, both passes are real, with a depth-only
        // pass 1 and a depth-EQUAL color pass 2 sharing the pick FBO
        // depth attachment within a single render pass.
        //
        // Scene flag `_webgpuPickPreciseEnabled` set on first
        // `Scene.pickPreciseAsync` call. The 2× translucent
        // rasterization cost is paid only when this flag is true, and
        // only for the precise pick path (regular `pick()` and
        // `pickHover()` keep their own pipelines).
        const wantPrecise = scene?._webgpuPickPreciseEnabled === true;
        if (wantPrecise) {
          if (!defined(primCache.pickPrecisePass1Pipeline)) {
            primCache.pickPrecisePass1Pipeline =
              pipelineCache.getPickPrecisePass1Pipeline(
                matInfo.alphaMode,
                matInfo.isDoubleSided,
                primCache.materialDefines | 0,
              );
          }
          if (
            matInfo.alphaMode === AlphaModes.BLEND &&
            !defined(primCache.pickPrecisePass2Pipeline)
          ) {
            primCache.pickPrecisePass2Pipeline =
              pipelineCache.getPickPrecisePass2Pipeline(
                matInfo.alphaMode,
                matInfo.isDoubleSided,
                primCache.materialDefines | 0,
              );
          }
          // Both precise passes need stencilReference=1 set on the
          // render pass encoder before their draw. Pass 1's
          // `passOp: replace` writes 1, replacing the cleared 0, and
          // pass 2's `compare: equal` matches stencil == 1, so only
          // pass-1-covered pixels survive. Without the reference the
          // stencil mechanism is non-functional: pass 1 writes 0 (the
          // default ref), which is identical to the FBO clear value, so
          // pass 2 fires on every pixel rather than only pass-1 winners.
          // `applyPerEncoderState` reads `renderState.stencilTest.reference`
          // and calls `passEncoder.setStencilReference()` when nonzero.
          const preciseRenderState = {
            ...modelRenderState,
            stencilTest: { reference: 1 },
          };
          const precisePass1Cmd = new WebGPUDrawCommand({
            ...sharedPickDrawArgs,
            pipeline: primCache.pickPrecisePass1Pipeline,
            renderState: preciseRenderState,
          });
          const precisePass2Cmd = defined(primCache.pickPrecisePass2Pipeline)
            ? new WebGPUDrawCommand({
                ...sharedPickDrawArgs,
                pipeline: primCache.pickPrecisePass2Pipeline,
                renderState: preciseRenderState,
              })
            : undefined;
          attachPickVariantsToColorCommand(webgpuCmd, {
            precisePass1: precisePass1Cmd,
            precisePass2: precisePass2Cmd,
          });
        }
      }

      // Metadata-pick command, the producer behind scene.pickMetadata. Built
      // only during a metadata-pick pass (`frameState.pickingMetadata`) and
      // only for a metadata-bearing, non-classifier primitive. The
      // `selectCommandVariant` dispatcher returns this command from
      // `derivedCommands.pickingMetadata.pickMetadataCommand` when
      // `frameState.pickingMetadata` is set. It reuses the same bind groups,
      // vertex buffers and index buffer as the color and pick commands, so no
      // new pipeline layout is needed; only the pipeline, whose fragment writes
      // the metadata RGBA, and the prepended generated metadata-pick chunk
      // differ. The gate is tight so a normal render or regular pick pass is
      // byte-identical: the block is never entered unless pickMetadata is
      // actively running.
      const pickedMetadataInfo = frameState.pickedMetadataInfo;
      const primitiveHasMetadata =
        (primCache.materialDefines &
          (ShaderDefine.MODEL_HAS_METADATA |
            ShaderDefine.MODEL_HAS_PROPERTY_TEXTURES |
            ShaderDefine.MODEL_HAS_PROPERTY_TABLES)) !==
        0;
      if (
        frameState.pickingMetadata === true &&
        defined(pickedMetadataInfo) &&
        primitiveHasMetadata &&
        !isClassifier &&
        defined(glTFPrimitive) &&
        defined(primCache._metadataWGSL)
      ) {
        const pickWGSL = generateMetadataPickWGSL(
          model as unknown as Parameters<typeof generateMetadataPickWGSL>[0],
          glTFPrimitive,
          pickedMetadataInfo.propertyName,
          runtimeNode,
        );
        if (defined(pickWGSL)) {
          // Publish the pick chunk and its property-folded hash so the pipeline
          // cache prepends it and keys the pick module per picked property.
          pipelineCache.setMetadataPickWGSL(pickWGSL.wgsl, pickWGSL.classHash);
          const pickMetadataPipeline = pipelineCache.getPickMetadataPipeline(
            matInfo.alphaMode,
            matInfo.isDoubleSided,
            primCache.materialDefines | 0,
          );
          const pickMetadataCmd = new WebGPUDrawCommand({
            bindGroups: [
              nodeCameraBG,
              mergedMaterialBG,
              mergedInstanceBG,
              cache.effectsBG,
            ],
            bindGroupDynamicOffsets: webgpuCmdArgs.bindGroupDynamicOffsets,
            vertexBuffers: vertexBuffers,
            indexBuffer: primCache.indexBuffer || undefined,
            indexCount: primCache.indexCount || 0,
            indexFormat: primCache.indexFormat || "uint16",
            vertexCount: primCache.vertexCount || 0,
            instanceCount: instanceCount,
            pass: primaryPass,
            owner: model,
            boundingVolume: commandBoundingVolume,
            modelMatrix: modelMatrix,
            cull: model._cull ?? true,
            renderState: modelRenderState,
            pickOnly: true,
            pipeline: pickMetadataPipeline,
            ...nonColorShadowFlags,
          });
          attachPickMetadataToColorCommand(webgpuCmd, pickMetadataCmd);
        }
      }

      // Velocity command derivation. When TAA is on
      // (frameState.taaEnabled), attach a velocity-only draw command
      // alongside the color command. The SceneRenderer's velocity pass
      // (`_runVelocityPass`) walks the frustum command lists, picks any
      // command carrying a `.velocityCommand` slot, and dispatches it
      // into a single-target rg16float render pass sharing scene depth
      // read-only. It reuses the color command's bind groups, vertex
      // buffers, index buffer and instance count; the only differences
      // are the velocity-variant pipeline and the absence of blend and
      // depth-write state. Materialized once per primitive per frame.
      //
      // Translucent (BLEND) primitives emit no velocity: they do not
      // write scene depth in the color pass, so the velocity pass's
      // read-only depth attachment cannot establish visibility for them.
      // Routing translucent velocity through OIT-style accumulation
      // needs more architectural work, because the rg16float resolve
      // target does not accumulate cleanly with src-alpha blending.
      if (
        motionEnabled &&
        matInfo.alphaMode !== AlphaModes.BLEND &&
        !isClassifier
      ) {
        if (!defined(primCache.velocityPipeline)) {
          primCache.velocityPipeline = pipelineCache.getVelocityPipeline(
            matInfo.alphaMode,
            matInfo.isDoubleSided,
            // The velocity pipeline must use the same per-variant
            // pipeline layout as the color pipeline so it pairs with the
            // same merged group-1 bind group at draw time.
            primCache.materialDefines | 0,
          );
        }
        const velocityCmd = new WebGPUDrawCommand({
          pipeline: primCache.velocityPipeline,
          bindGroups: [
            nodeCameraBG, // per-runtime-node camera bind group
            mergedMaterialBG,
            mergedInstanceBG,
            cache.effectsBG,
          ],
          // Motion vectors are derived from the same camera block, including
          // its previous relative-to-eye pair, so they bind the same slice.
          bindGroupDynamicOffsets: webgpuCmdArgs.bindGroupDynamicOffsets,
          vertexBuffers: vertexBuffers,
          indexBuffer: primCache.indexBuffer || undefined,
          indexCount: primCache.indexCount || 0,
          indexFormat: primCache.indexFormat || "uint16",
          vertexCount: primCache.vertexCount || 0,
          instanceCount: instanceCount,
          pass: primaryPass,
          owner: model,
          boundingVolume: commandBoundingVolume,
          modelMatrix: modelMatrix,
          cull: model._cull ?? true,
          renderState: modelRenderState,
          ...nonColorShadowFlags,
        });
        webgpuCmd.velocityCommand = velocityCmd;
      }

      // EDGES_ONLY suppresses the surface command for edge-bearing
      // primitives so only the edge pass renders, giving a CAD
      // wireframe. Mirrors WebGL's early return in
      // `ModelDrawCommand.pushCommands`, which skips `_originalCommand`
      // while still pushing the edge command via `pushEdgeCommands`. The
      // edge emitter below is still reached, since it gates separately on
      // the same mode. Velocity and pick variants attached to
      // `webgpuCmd` ride along on the un-pushed command and are
      // harmless. The `isClassifier` second-pass block below never
      // coincides with this, because classifiers emit no edges.
      if (!suppressSurfaceForEdgesOnly) {
        commandList.push(webgpuCmd);
      }

      // Emit the wrapped copy of the surface command, mirroring WebGL's
      // `derive2DCommand`. Same pipeline / material / instance / effects
      // bind groups and geometry as the primary command; only @group(0) (the
      // camera UB) is swapped for the y-shifted one and the bounding volume is
      // moved to match, so the half of the model clipped by one 2D viewport is
      // drawn in the other. `idlDuplicateActive` is only ever true in SCENE2D
      // for an IDL-crossing non-projectTo2D model, so this block is skipped
      // (and no resources allocated) for every other model/mode.
      if (
        idlDuplicateActive &&
        nodeIdlCameraBG !== null &&
        !suppressSurfaceForEdgesOnly
      ) {
        const idlBindGroups = webgpuCmdArgs.bindGroups.slice();
        idlBindGroups[0] = nodeIdlCameraBG;
        // Under the arena the duplicate usually shares the primary command's
        // group-0 bind group, because both sit on the same ring page, and
        // differs only in its dynamic offsets. Swap both so the wrapped copy
        // can never read the primary view's camera slice. The light offset
        // inside that array is deliberately identical: the duplicate shifts the
        // model matrix, not the eye, so it reads the same camera-relative light
        // block.
        const idlDynamicOffsets = webgpuCmdArgs.bindGroupDynamicOffsets.slice();
        idlDynamicOffsets[0] = nodeIdlCameraOffsets ?? undefined;
        const idlCmd = new WebGPUDrawCommand({
          ...webgpuCmdArgs,
          bindGroups: idlBindGroups,
          bindGroupDynamicOffsets: idlDynamicOffsets,
          boundingVolume: nodeIdlBoundingSphere2D,
          modelMatrix: nodeIdlModelMatrix2D,
          ...nonColorShadowFlags,
        });
        commandList.push(idlCmd);
      }

      // For `classificationType: BOTH`, emit a second command targeting
      // the second pass. Same args as the primary command except the
      // `pass` field. Both commands share the same pipeline, bind groups
      // and vertex buffers: the renderer already computed those for the
      // primary command and they are identical for the second pass,
      // because the depth-sample classifier does not distinguish TERRAIN
      // from 3D Tile in its pipeline state, only in the pass enum the
      // dispatcher routes through.
      if (isClassifier && drawPasses.length > 1) {
        for (let p = 1; p < drawPasses.length; p++) {
          const extraCmd = new WebGPUDrawCommand({
            ...webgpuCmdArgs,
            pass: drawPasses[p],
          });
          commandList.push(extraCmd);
        }
      }

      // When the model is a classifier the classification commands have
      // already been pushed. The remaining variants — the tile-batch dual
      // command, translucent depth-write, and the edge emitter — do not
      // apply: classifiers do not pick, so no pick FBO entry is needed
      // and WebGL's ClassificationModelDrawCommand also skips pick; they
      // emit no velocity, since classified content has no TAA; and they
      // do not run the edge stage, because the classifier FS is a
      // depth-sample emit rather than the lit PBR FS that hosts the edge
      // overlay. Skip the rest of this primitive's emission.
      if (isClassifier) {
        continue;
      }

      // Derived silhouette-colour command, matching WebGL's
      // `deriveSilhouetteColorCommand`. It uses a separate material UB so
      // the base command keeps `_pad_tt2 = 0` (normal shading, stencil
      // write) while this one carries `_pad_tt2 = 1`, where the VS
      // inflates clip xy along the eye-space normal and the FS emits
      // silhouetteColor. This is the same one-shader-two-uniform-states
      // approach WebGL takes via its `model_silhouettePass` uniform
      // clone. The pipeline's stencil NOT-EQUAL test, against the same
      // per-draw reference the base command stamped, cuts the model body
      // out of the inflated draw so only the rim survives. It follows the
      // batch-table translucent-class second-UB pattern below. EDGES_ONLY
      // suppresses the surface, and therefore its rim. During pick passes
      // the command is skipped because it has no pick variant and is not
      // pickOnly, matching WebGL's `hasSilhouette && !passes.pick`.
      if (modelHasSilhouette && !suppressSurfaceForEdgesOnly) {
        if (!defined(primCache.materialBufferSilhouette)) {
          primCache.materialBufferSilhouette = WebGPUBuffer.createUniformBuffer(
            device,
            MATERIAL_UNIFORM_SIZE,
            `Prim material (silhouette)`,
          );
          primCache.materialDataSilhouette = new Float32Array(
            MATERIAL_UNIFORM_SIZE / 4,
          );
          primCache.materialUploadStateSilhouette =
            createPackedMaterialUploadState(primCache.materialDataSilhouette);
        }
        const silData = primCache.materialDataSilhouette;
        // Mirror the primary UB byte-for-byte (it already carries this
        // frame's flags / split / model-color lanes), then stamp the
        // silhouette lanes on top.
        silData.set(primCache.materialData);
        // Without a real NORMAL attribute there is no inflation; WebGL
        // strips the stage via `#ifndef HAS_NORMALS`, and a zero expand
        // keeps the WGSL helper's early-return path NaN-free.
        const silhouetteHasNormals = defined(primCache.normalBuffer);
        silData[105] = silhouetteHasNormals ? silhouetteExpandX : 0.0;
        silData[106] = silhouetteHasNormals ? silhouetteExpandY : 0.0;
        silData[107] = 1.0; // silhouette-pass flag
        const silColor = model.silhouetteColor;
        silData[112] = silColor.red;
        silData[113] = silColor.green;
        silData[114] = silColor.blue;
        silData[115] = silColor.alpha;
        if (
          uploadPackedMaterialUniformsIfChanged(
            device,
            primCache.materialBufferSilhouette.buffer,
            silData,
            primCache.materialUploadStateSilhouette ??
              (primCache.materialUploadStateSilhouette =
                createPackedMaterialUploadState(silData)),
          )
        ) {
          if (defined(preparationWork)) {
            preparationWork.materialUploads++;
          }
        }

        // Render the rim in the translucent pass if either the base
        // command or the silhouette colour is translucent, matching WebGL.
        const silhouettePassTranslucent =
          matInfo.alphaMode === AlphaModes.BLEND || silhouetteTranslucent;
        if (!defined(primCache.silhouetteColorPipeline)) {
          primCache.silhouetteColorPipeline =
            pipelineCache.getSilhouetteColorPipeline(
              matInfo.alphaMode,
              matInfo.isDoubleSided,
              primCache.materialDefines | 0,
              silhouettePassTranslucent,
            );
        }
        const mergedMaterialBGSilhouette = getOrCreateMergedMaterialBindGroup(
          primCache,
          MERGED_MATERIAL_SLOT_SILHOUETTE,
          device,
          pipelineCache,
          primCache.materialBufferSilhouette,
          primCache.textureEntries,
          featureIdEntries,
          iblEntries,
          primCache.materialDefines | 0,
          frameState,
        );
        const silhouetteCmd: ModelDrawCommand = new WebGPUDrawCommand({
          pipeline: primCache.silhouetteColorPipeline,
          bindGroups: [
            nodeCameraBG,
            mergedMaterialBGSilhouette,
            mergedInstanceBG,
            cache.effectsBG,
          ],
          bindGroupDynamicOffsets: webgpuCmdArgs.bindGroupDynamicOffsets,
          vertexBuffers: vertexBuffers,
          indexBuffer: primCache.indexBuffer || undefined,
          indexCount: primCache.indexCount || 0,
          indexFormat: primCache.indexFormat || "uint16",
          vertexCount: primCache.vertexCount || 0,
          instanceCount: instanceCount,
          pass: silhouettePassTranslucent ? Pass.TRANSLUCENT : primaryPass,
          owner: model,
          boundingVolume: commandBoundingVolume,
          modelMatrix: modelMatrix,
          cull: model._cull ?? true,
          // Stencil reference for the NOT-EQUAL cutout — same value the
          // base command stamped. WebGL also drops castShadows /
          // receiveShadows on the derived command; WebGPU shadow-cast
          // tagging is simply not attached here.
          renderState: { stencilTest: { reference: silhouetteStencilRef } },
          ...nonColorShadowFlags,
        });
        // The rim needs every surface of the model stamped first, including
        // a transmissive surface the frustum loop draws after the opaque pass.
        silhouetteCmd._drawsAfterOwnerSurfaces = true;
        silhouetteColorCommands.push(silhouetteCmd);
      }

      // Dual-command emission. When the primary command class is opaque
      // (passClass === 0) and the primitive has a batch table active,
      // also emit a translucent-class derived command so per-feature
      // styling can flip individual features to translucent without
      // pipeline state changes. Mirrors WebGL's
      // `deriveTranslucentCommand` in `Cesium3DTileBatchTable.js`. The FS
      // uses `material.tileBatchFlags.x` (passClass) to discard the
      // wrong-class features at each pass. A separate material UB lets
      // the two commands hold passClass = 0 and passClass = 1
      // independently without a per-frame second writeBuffer collision.
      const hasBatchTable =
        defined(featureIdRes) &&
        (featureIdRes.flags & MaterialFlags.HAS_BATCH_TABLE) !== 0;
      // Mirror WebGL's ModelDrawCommand.pushCommands economics: only emit the
      // translucent-class twin when the applied style actually mixes
      // per-feature opacity. `model.styleCommandsNeeded` must be read fresh
      // every frame. It is a cheap field read that Model.updateFeatureTables
      // keeps current on style mutation, and caching it would go stale across a
      // style change. For an unstyled batch-table tile it is ALL_OPAQUE(0) at
      // steady state, because Model.applyStyle sets it defined on the first
      // feature-table realization, which suppresses an all-discard phantom twin
      // that would re-run the full VS, rasterization and per-fragment batch
      // fetch only to `discard` every fragment. An `undefined` signal, meaning
      // the feature table is not yet realized, still emits the twin, matching
      // WebGL's `defined()` guard: never skip on an unknown signal.
      //
      // The opaque primary is deliberately not suppressed under
      // ALL_TRANSLUCENT. The primary command carries this primitive's pick
      // derivative (`attachPickToColorCommand`) while the twin carries none,
      // and pick dispatch is per-command from the command list
      // (`WebGPUSceneRenderer.executeWebGPUCommand`), so suppressing the
      // primary would drop feature pick on all-translucent tiles. Under
      // ALL_TRANSLUCENT the primary's passClass=0 shader discards every
      // fragment, so the residual opaque draw is visually correct — the twin
      // renders the geometry — and costs only a small redundant draw in a rare
      // case. Suppressing it would first require the twin to carry a pick
      // derivative.
      const scn = model.styleCommandsNeeded;
      const emitTranslucentTwin =
        !defined(scn) || scn !== StyleCommandsNeeded.ALL_OPAQUE;
      // The dual translucent-class command is a surface derivative —
      // per-feature styling of the same geometry — so EDGES_ONLY must
      // suppress it alongside the primary surface command above;
      // otherwise the surface would still render through the batch-table
      // styling path in wireframe mode.
      if (
        passClass === 0 &&
        hasBatchTable &&
        !suppressSurfaceForEdgesOnly &&
        emitTranslucentTwin
      ) {
        if (!defined(primCache.materialBufferTranslucent)) {
          primCache.materialBufferTranslucent =
            WebGPUBuffer.createUniformBuffer(
              device,
              MATERIAL_UNIFORM_SIZE,
              `Prim material (translucent class)`,
            );
          primCache.materialDataTranslucent = new Float32Array(
            MATERIAL_UNIFORM_SIZE / 4,
          );
          primCache.materialUploadStateTranslucent =
            createPackedMaterialUploadState(primCache.materialDataTranslucent);
          // The translucent-class material UB is an alternate buffer;
          // the merged group 1 bind group for this pass is built per
          // frame at the draw command site below using
          // `materialBufferTranslucent` instead of the primary
          // `materialBuffer`.
        }
        // Pack with passClass=1, the only field that differs from the
        // primary. Re-running the full packer costs about 768 extra
        // bytes of writeBuffer per batch-table primitive per frame,
        // which is negligible against the per-fragment savings of
        // correct classification.
        if (defined(preparationWork)) {
          preparationWork.materialPacks++;
        }
        const translucentMaterialUploadState =
          primCache.materialUploadStateTranslucent ??
          (primCache.materialUploadStateTranslucent =
            createPackedMaterialUploadState(primCache.materialDataTranslucent));
        packMaterialUniforms(
          primCache.materialDataTranslucent,
          translucentMaterialUploadState.currentWords,
          nodeModelMatrix,
          matInfo,
          primHasSkinning,
          primHasMorphTargets,
          pickColor,
          prevNodeModelMatrixForPack,
          motionEnabled,
          1, // passClass = translucent
        );
        // Mirror the primary UB's split-scalar pad lanes (floats 38/39 =
        // _pad_end2/_pad_end3). packMaterialUniforms just zeroed them, so
        // without this the derived translucent-class command of a split
        // batch-table model would render unsplit.
        primCache.materialDataTranslucent[38] = modelSplitDirection;
        primCache.materialDataTranslucent[39] = modelSplitPositionPx;
        // Mirror the primary UB's model-colour lanes (floats 184-187 =
        // _pad_reserved8, float 175 = motionFlags.w). packMaterialUniforms
        // just zeroed them, so without this the derived translucent-class
        // command of a coloured batch-table model would render untinted.
        if (modelHasColor) {
          primCache.materialDataTranslucent[175] = modelColorBlend;
          primCache.materialDataTranslucent[184] = modelColor.red;
          primCache.materialDataTranslucent[185] = modelColor.green;
          primCache.materialDataTranslucent[186] = modelColor.blue;
          primCache.materialDataTranslucent[187] = modelColor.alpha;
        }
        // Mirror the post-pack instancing / featureId flag patch from
        // the primary buffer so the translucent UB observes the same
        // FLAG_HAS_INSTANCING / FLAG_HAS_FEATURE_ID_* / FLAG_HAS_BATCH_TABLE
        // bits the FS gates the dual-discard branch on.
        {
          let currentFlags = translucentMaterialUploadState.currentWords[28];
          if (hasInstancing && instanceCount > 1) {
            currentFlags |= FLAG_HAS_INSTANCING;
          }
          if (defined(featureIdRes)) {
            currentFlags |= featureIdRes.flags;
          }
          translucentMaterialUploadState.currentWords[28] = currentFlags;
        }
        if (
          uploadPackedMaterialUniformsIfChanged(
            device,
            primCache.materialBufferTranslucent.buffer,
            primCache.materialDataTranslucent,
            translucentMaterialUploadState,
          )
        ) {
          if (defined(preparationWork)) {
            preparationWork.materialUploads++;
          }
        }

        // Translucent-pass pipeline: BLEND alphaMode regardless of the
        // primary's mode so the second draw composites properly.
        if (!defined(primCache.translucentPipeline)) {
          primCache.translucentPipeline = pipelineCache.getPipeline(
            AlphaModes.BLEND,
            matInfo.isDoubleSided,
            // The translucent dual-command pipeline shares the same
            // per-variant materialBGL as the primary so the
            // mergedMaterialBGTranslucent below validates against it.
            primCache.materialDefines | 0,
          );
        }
        // Translucent-class merged group 1 bind group. Same shape as the
        // primary `mergedMaterialBG` but with the alternate
        // `materialBufferTranslucent` instead.
        const mergedMaterialBGTranslucent = getOrCreateMergedMaterialBindGroup(
          primCache,
          MERGED_MATERIAL_SLOT_TRANSLUCENT,
          device,
          pipelineCache,
          primCache.materialBufferTranslucent,
          primCache.textureEntries,
          featureIdEntries,
          iblEntries,
          primCache.materialDefines | 0,
          frameState,
        );
        // Translucent-twin ready gate. The twin's color pipeline
        // (`getPipeline(BLEND,...)` above) is compiled via
        // `createRenderPipelineAsync` and is null while cooking. Build and push
        // the twin only once its pipeline is ready; a null pipeline must never
        // be bound into `WebGPUDrawCommand`, which requires one. The
        // `if (!defined(...translucentPipeline))` block above re-polls each
        // frame, so the twin appears within one frame of the compile landing.
        if (defined(primCache.translucentPipeline)) {
          const translucentCmd: ModelDrawCommand = new WebGPUDrawCommand({
            pipeline: primCache.translucentPipeline,
            bindGroups: [
              nodeCameraBG, // per-runtime-node camera bind group
              mergedMaterialBGTranslucent,
              mergedInstanceBG,
              cache.effectsBG,
            ],
            bindGroupDynamicOffsets: webgpuCmdArgs.bindGroupDynamicOffsets,
            vertexBuffers: vertexBuffers,
            indexBuffer: primCache.indexBuffer || undefined,
            indexCount: primCache.indexCount || 0,
            indexFormat: primCache.indexFormat || "uint16",
            vertexCount: primCache.vertexCount || 0,
            instanceCount: instanceCount,
            pass: Pass.TRANSLUCENT,
            owner: model,
            boundingVolume: commandBoundingVolume,
            modelMatrix: modelMatrix,
            cull: model._cull ?? true,
            renderState: modelRenderState,
            ...styledTranslucentShadowFlags,
          });
          // The native cast pass is geometry-only today: it cannot consume the
          // twin's feature-style alpha/discard state. The primary command is
          // retained even for ALL_TRANSLUCENT styling, so it is the single
          // geometric caster and the visible twin only receives shadows. This
          // avoids a second identical depth raster without removing coverage.
          // A dedicated style-aware cast command that binds feature
          // visibility, alpha and clipping inputs would replace both.
          // OIT reachability for the per-feature-styled translucent twin,
          // which is the real translucent-model case: an opaque primary plus
          // this BLEND-class twin, gated on `styleCommandsNeeded` mixing
          // opacity. The twin is always Pass.TRANSLUCENT and is only built
          // inside the `defined(primCache.translucentPipeline)` async ready
          // gate, so attaching the OIT variant here respects that gate. The
          // BLEND-alphaMode config matches the twin's own pipeline. It is
          // inert when the containment gate is off, leaving that path
          // byte-identical.
          const twinOIT = pipelineCache.getOITColorConfig(
            AlphaModes.BLEND,
            matInfo.isDoubleSided,
            primCache.materialDefines | 0,
          );
          if (twinOIT) {
            translucentCmd._shaderCode = twinOIT.shaderCode;
            translucentCmd._pipelineConfig = twinOIT.pipelineConfig;
          }
          // The selective depth-write variant is not only for tile-owned
          // models, where Cesium3DTile sets
          // `depthForTranslucentClassification = true`. Standalone Models —
          // including any glTF added via `viewer.scene.primitives.add(...)`
          // and any Model used as a classifier — need it too, so that
          // `pickPosition` and ground/Vector3DTile classifiers do not see
          // through them. It is opt-in via
          // `model.depthWriteForTranslucentPicking`, which defaults to false
          // to preserve performance, and automatic when
          // `model.classificationType !== undefined`.
          if (
            primCache.depthWritePipeline &&
            (model.depthWriteForTranslucentPicking === true ||
              defined(model.classificationType))
          ) {
            translucentCmd.depthForTranslucentClassification = true;
            translucentCmd.classificationDepthPipeline =
              primCache.depthWritePipeline;
          }
          commandList.push(translucentCmd);
        }
      }

      // Emit edge visibility commands for primitives that carry
      // `EXT_mesh_primitive_edge_visibility` data. The edges render into
      // the WebGPUEdgeFramebuffer MRT via the redirect in
      // `WebGPUSceneRenderer._execute3DTilePasses`, and the composite
      // pass overlays them onto scene color.
      //
      // Resources are built once per primitive and reused across
      // frames; the per-frame cost is two `writeBuffer` calls for the
      // camera and edge uniform UBs. Primitives without edge data skip
      // the whole block, because `extractEdgeGeometry` early-returns.
      //
      // The whole emitter is gated on
      // `edgeDisplayMode !== SURFACES_ONLY`. SURFACES_ONLY is the
      // default, so until the host app opts into SURFACES_AND_EDGES or
      // EDGES_ONLY, extension edges are fully suppressed, matching
      // WebGL's early return in `ModelDrawCommand.pushEdgeCommands`.
      // Gating only on `defined(edgeVisibility)` would draw edges
      // regardless of the mode.
      const edgeGltfPrimitive = rp.primitive || rp._primitive;
      if (
        defined(edgeGltfPrimitive?.edgeVisibility) &&
        edgeDisplayMode !== EdgeDisplayMode.SURFACES_ONLY
      ) {
        if (!defined(cache.edgeEmitterCache)) {
          cache.edgeEmitterCache = createEdgeEmitterCache();
        }
        const sceneSampleCount = context._msaaSamples ?? 1;
        const sceneColorFormat = context._sceneColorFormat ?? "bgra8unorm";
        ensureEdgeEmitterPipeline(
          cache.edgeEmitterCache,
          device,
          sceneColorFormat,
          sceneSampleCount,
        );

        // Build per-primitive edge buffers lazily. If the primitive's
        // edge data hasn't been extracted yet, do it now; otherwise
        // reuse the cached GPUBuffers.
        if (!defined(primCache.edgeResources)) {
          // Pull per-vertex feature IDs from the glTF FEATURE_ID_0
          // attribute when present. Mirrors the WebGL edge stage in
          // `EdgeVisibilityPipelineStage`: look up by
          // `featureIds[0].setIndex`, find the matching `attributes`
          // entry, then read its `typedArray`. When absent, the emitter
          // falls back to writing 0 in id.g and the consumer's gate
          // stays off.
          let edgeFeatureIdData = null;
          const fidSets = edgeGltfPrimitive.featureIds;
          if (defined(fidSets) && fidSets.length > 0) {
            const fidSet = fidSets[0];
            if (
              defined(fidSet?.setIndex) &&
              defined(edgeGltfPrimitive.attributes)
            ) {
              const fidAttr = edgeGltfPrimitive.attributes.find(
                (attr: {
                  semantic?: string;
                  name?: string;
                  typedArray?:
                    Uint8Array | Uint16Array | Uint32Array | Float32Array;
                  [key: string]: unknown;
                }) =>
                  attr.semantic === "_FEATURE_ID" ||
                  (attr.name && attr.name.startsWith("_FEATURE_ID_")),
              );
              if (defined(fidAttr) && defined(fidAttr.typedArray)) {
                edgeFeatureIdData = fidAttr.typedArray;
              }
            }
          }
          // Pass per-vertex COLOR_0 as normalized RGBA so the emitter can
          // resolve per-edge colors the same way WebGL does: override,
          // then vertex color, then the no-override sentinel. The
          // primitive-level and per-lineString `materialColor` overrides
          // are read inside `extractEdgeGeometry` directly off the
          // edgeVisibility object.
          let edgeVertexColors = null;
          if (geometry.hasColor0 && defined(geometry.color0Data)) {
            const colorFloat = normalizeColorData(
              geometry.color0Data,
              geometry.color0ComponentType,
              geometry.color0Normalized,
            );
            const components = geometry.color0ComponentCount ?? 4;
            edgeVertexColors = expandColorsToRGBA(
              colorFloat as Float32Array,
              components,
              geometry.vertexCount,
            );
          }
          const edgeGeom = extractEdgeGeometry(
            edgeGltfPrimitive as unknown as Parameters<
              typeof extractEdgeGeometry
            >[0],
            geometry.positionData,
            edgeFeatureIdData as unknown as Parameters<
              typeof extractEdgeGeometry
            >[2],
            edgeVertexColors,
          );
          if (defined(edgeGeom)) {
            primCache.edgeResources = createEdgePrimitiveResources(
              device,
              cache.edgeEmitterCache,
              edgeGeom,
            );
            // Track per-primitive whether feature IDs were populated;
            // the model-FS effects bind group reads this through the
            // model-level rollup (`cache.hasEdgeFeatureIds`) to flip
            // the inline detection's per-feature gate.
            if (primCache.edgeResources) {
              primCache.edgeResources.hasFeatureIds = !!edgeGeom.hasFeatureIds;
              if (edgeGeom.hasFeatureIds) {
                cache.hasEdgeFeatureIds = true;
              }
            }
          } else {
            // Mark this primitive as having no edges so the extraction
            // does not repeat every frame. `false` is a sentinel
            // distinct from `undefined`, which means "not yet checked".
            primCache.edgeResources = false;
          }
        }

        if (primCache.edgeResources) {
          // Compute MVP = projection * view * nodeModelMatrix and
          // MV = view * nodeModelMatrix. This must use the node-level
          // matrix, the same one the surface packs via
          // packCameraUniforms, rather than the model-level
          // `modelMatrix`. Edge positions are model-space, so for a glTF
          // whose node carries a scale — the
          // EXT_mesh_primitive_edge_visibility sample's ~1e4 model-space
          // coords scale by ~0.0012 to reach world — the model-level
          // matrix omits that scale and projects every edge roughly
          // 1e4 m off-screen. RTE is not applied here, which is
          // acceptable at typical distances.
          const us = context.uniformState;
          const vp = us?.viewProjection;
          const view = us?.view;
          let mvp;
          if (defined(vp)) {
            mvp = Matrix4.multiply(vp, nodeModelMatrix, scratchEdgeMVP);
          } else {
            mvp = Matrix4.clone(nodeModelMatrix, scratchEdgeMVP);
          }
          const mvpData = Matrix4.toArray(mvp, scratchEdgeMVPArray);

          let mv;
          if (defined(view)) {
            mv = Matrix4.multiply(view, nodeModelMatrix, scratchEdgeMV);
          } else {
            mv = Matrix4.clone(nodeModelMatrix, scratchEdgeMV);
          }
          const mvData = Matrix4.toArray(mv, scratchEdgeMVArray);

          // Edge color: this uniform is the fallback surface color, used
          // only when an edge writes the `a_edgeColor.a < 0` "no override"
          // sentinel. The per-primitive `materialColor`, per-lineString
          // `materialColor`, and per-vertex COLOR_0 overrides are carried
          // per-edge in the @location(7) vertex attribute, matching WebGL's
          // `a_edgeColor`. The fallback is therefore the model's base color,
          // not black, because WebGL's EdgeVisibilityStageFS keeps the
          // surface fragment color when no per-edge override is authored.
          const mc = model.color;
          const edgeColor = {
            r: mc?.red ?? 1.0,
            g: mc?.green ?? 1.0,
            b: mc?.blue ?? 1.0,
            a: mc?.alpha ?? 1.0,
          };

          // Viewport for NDC→pixel offset math in the wide-line VS.
          const vpW = context.drawingBufferWidth ?? 1;
          const vpH = context.drawingBufferHeight ?? 1;
          // Line width: prefer the model's per-edge override if it
          // ever lands on the model object; default to 2 px for a
          // visibly-non-degenerate edge regardless of DPR.
          const lineWidth = model._edgeLineWidth ?? 2.0;
          // Line pattern: 0xffff = solid. Per-model override slot
          // ready for `_edgeLinePattern` to land later.
          const linePattern = (model._edgeLinePattern ?? 0xffff) & 0xffff;

          // Snap lanes. The pick color is the same per-glTF-primitive ID the
          // surface's pick and snap draws emit — `ensurePickId` keyed on
          // nodeIdx_primIdx, resolved above as `pickColor`. The log-depth
          // encode pair is derived by `packCameraLogDepthLanes`, the single
          // home for that math, from the same uniformState the model's camera
          // UB lanes read at this exact update moment, so the edge snap
          // frag_depth compares coherently against the occluder-phase depth
          // the pick fleet wrote.
          packCameraLogDepthLanes(scratchEdgeLogLanes, 0, us);
          const snapLogFactor = scratchEdgeLogLanes[CAMERA_LOG_FACTOR_FLOAT];
          const snapLogNear = scratchEdgeLogLanes[CAMERA_LOG_NEAR_FLOAT];

          writeEdgeEmitterUniforms(
            device,
            primCache.edgeResources as EdgePrimitiveResources,
            mvpData as unknown as Float32Array,
            mvData as unknown as Float32Array,
            edgeColor,
            vpW,
            vpH,
            lineWidth,
            linePattern,
            pickColor ?? null,
            snapLogFactor,
            snapLogNear,
          );

          // The pipeline chosen here is provisional. It follows
          // scene._enableEdgeVisibility, the flag that also gates the edge
          // framebuffer allocation in WebGPUSceneRendererEnsureResources, but the
          // flag can flip and the framebuffer can still be allocating after this
          // command is built. The 3D-tile pass dispatcher therefore re-selects the
          // variant at execution time from the framebuffer the pass is actually
          // bound to (bindEdgePipelinesForPass in WebGPUEdgeVisibilityEmitter), so
          // an MRT pipeline can never reach a single-target pass or vice versa.
          const sceneForEdge = frameState?.scene;
          const edgeVisibilityOn = sceneForEdge?._enableEdgeVisibility === true;

          // Pick the destination pass and pipeline by mode, mirroring
          // WebGL's `ModelDrawCommand.pushEdgeCommands`:
          //   - EDGES_ONLY → `CESIUM_3D_TILE_EDGES_DIRECT` (Pass slot 12).
          //     The direct pass renders straight onto the scene
          //     framebuffer, which has one color attachment, so it always
          //     uses the single-target pipeline regardless of
          //     `_enableEdgeVisibility`; the MRT pipeline's 3 color
          //     targets would mismatch that single attachment and fail
          //     validation.
          //   - SURFACES_AND_EDGES → `CESIUM_3D_TILE_EDGES` (Pass slot 4):
          //     keep the MRT-versus-single selection, using MRT when the
          //     edge FBO is allocated and single-target as the fallback
          //     the 3D-tile dispatcher runs on the scene FB.
          // SURFACES_ONLY never reaches here, because the emitter is
          // gated off above.
          const edgesOnly = edgeDisplayMode === EdgeDisplayMode.EDGES_ONLY;
          const edgePass = edgesOnly
            ? Pass.CESIUM_3D_TILE_EDGES_DIRECT
            : Pass.CESIUM_3D_TILE_EDGES;
          const edgePipeline =
            edgeVisibilityOn && !edgesOnly
              ? cache.edgeEmitterCache.pipeline
              : cache.edgeEmitterCache.pipelineSingleTarget;
          const edgeCmd: ModelDrawCommand = new WebGPUDrawCommand({
            pipeline: edgePipeline,
            bindGroups: [
              primCache.edgeResources.cameraBG,
              primCache.edgeResources.edgeBG,
            ],
            vertexBuffers: [primCache.edgeResources.vertexBuffer],
            indexBuffer: primCache.edgeResources.indexBuffer,
            indexCount: primCache.edgeResources.indexCount,
            indexFormat: "uint32",
            instanceCount: 1,
            pass: edgePass,
            owner: model,
            boundingVolume: commandBoundingVolume,
            modelMatrix: modelMatrix,
            cull: model._cull ?? true,
            ...nonColorShadowFlags,
          });
          // The pass this command lands in is not decided until the
          // 3D-tile dispatcher runs, later in the same frame. Carry both
          // attachment variants so it can bind the matching one; the
          // EDGES_ONLY command goes to a pass that is never redirected, so
          // it keeps the single-target pipeline it was built with.
          if (!edgesOnly) {
            edgeCmd._edgeMrtPipeline = cache.edgeEmitterCache.pipeline;
            edgeCmd._edgeSceneFBPipeline =
              cache.edgeEmitterCache.pipelineSingleTarget;
          }
          commandList.push(edgeCmd);

          // Snapping-pass edge variant. Same draw args as the edge color
          // command — same quads, same bind groups — with only the
          // pipeline differing: `fragmentSnapMain` targets the RG32Uint
          // payload attachment and writes the pick key with the edge flag
          // set. Riding `derivedCommands.snapping.snapCommand` means
          // `executeSnapPayloadBatch`'s strict resolved-snap-variant
          // admission accepts it without loosening, which makes
          // `Snapping.selectBestHit`'s edge-over-surface preference live
          // on WebGPU. Materialized only for the current snap
          // mini-frame, exactly like the surface snap command above.
          if (frameState?.passes?.snap === true && pickColor) {
            const edgeSnapPipeline = ensureEdgeEmitterSnapPipeline(
              cache.edgeEmitterCache,
              device,
              isWebGPUPickLogDepthActive(
                context as unknown as Parameters<
                  typeof isWebGPUPickLogDepthActive
                >[0],
                frameState,
              ),
            );
            if (edgeSnapPipeline) {
              const edgeSnapCmd = new WebGPUDrawCommand({
                pipeline: edgeSnapPipeline,
                bindGroups: [
                  primCache.edgeResources.cameraBG,
                  primCache.edgeResources.edgeBG,
                ],
                vertexBuffers: [primCache.edgeResources.vertexBuffer],
                indexBuffer: primCache.edgeResources.indexBuffer,
                indexCount: primCache.edgeResources.indexCount,
                indexFormat: "uint32",
                instanceCount: 1,
                pass: edgePass,
                owner: model,
                boundingVolume: commandBoundingVolume,
                modelMatrix: modelMatrix,
                cull: model._cull ?? true,
                pickOnly: true,
                ...nonColorShadowFlags,
              });
              attachSnapToColorCommand(edgeCmd, edgeSnapCmd);
            }
          }
        }
      }
    }

    // Capture this frame's `nodeModelMatrix` into the per-node cache
    // slot so the next frame's pack reads it as `prev`. Mirrors the
    // model-level capture at the end of `update()`. Only fires for
    // non-identity nodes, since identity nodes share
    // `cache.prevModelMatrix`; the slot lives on the already-allocated
    // `cache.nodes[nodeIdx]`. The scratch matrix is cloned because
    // `scratchNodeModelMatrix` is reused across nodes per frame.
    if (
      !pipelineWarmupOnly &&
      !transformIsIdentity &&
      defined(cache.nodes[nodeIdx])
    ) {
      const ncForPrev = cache.nodes[nodeIdx];
      if (!defined(ncForPrev.prevNodeModelMatrix)) {
        ncForPrev.prevNodeModelMatrix = Matrix4.clone(nodeModelMatrix);
      } else {
        Matrix4.clone(nodeModelMatrix, ncForPrev.prevNodeModelMatrix);
      }
    }
  }

  // Push the derived silhouette-colour commands after every base command
  // of this model. WebGL's `ModelSceneGraph.pushDrawCommands` gathers
  // them separately and appends for the same reason: the rim must not
  // draw on top of the model's own later primitives before those have
  // stamped stencil.
  for (let i = 0; i < silhouetteColorCommands.length; i++) {
    commandList.push(silhouetteColorCommands[i]);
  }

  // Capture this frame's modelMatrix as `prevModelMatrix` so the next
  // frame's primitive pack reads the correct previous value. This runs
  // at the end of update so every primitive saw the same prev-frame
  // value during its pack call. For static models the value never
  // changes; for animated entities, whose transforms the host app
  // updates each frame, the per-frame delta drives the per-pixel
  // velocity output gated on `frameState.taaEnabled`.
  if (!pipelineWarmupOnly) {
    if (!defined(cache.prevModelMatrix)) {
      cache.prevModelMatrix = Matrix4.clone(modelMatrix);
    } else {
      Matrix4.clone(modelMatrix, cache.prevModelMatrix);
    }
  }
  // The node→primitive traversal above ran to completion, so
  // `cache.primitives` now holds every primitive this model will ever cache
  // for the current scene graph. This is recorded here, at the single tail
  // shared by the warmup and normal paths, rather than at the call site,
  // because the `_sceneGraph`/`_runtimeNodes` guard returns early without
  // visiting a node.
  cache._warmupTraversalComplete = true;
  if (defined(preparationWork)) {
    preparationWork.commandsEmitted += commandList.length - commandListStart;
  }
}

function areWebGPUModelColorPipelinesReady(model: ModelLike): boolean {
  const cache = model._webgpuCache;
  const pipelineCache = cache?.pipelineCache;
  if (!defined(cache) || !defined(pipelineCache)) {
    return false;
  }
  if (pipelineCache._pendingColorPipelines.size > 0) {
    return false;
  }
  const primitiveKeys = Object.keys(cache.primitives);
  if (primitiveKeys.length === 0) {
    // An empty primitive map is only "still preparing" until the warmup
    // traversal has walked the scene graph. A mesh-less glTF (a camera, light
    // or empty-node document) and one whose every primitive was dropped
    // because `extractPrimitiveGeometry` returned null — no POSITION or zero
    // vertices, a structural property of the loaded source rather than a
    // pending async fetch — both legitimately cache nothing, and nothing can
    // appear later without a scene-graph rebuild, which drops the whole cache.
    // Such a model has no pipeline left to wait on, so treating it as
    // never-ready would stall `Model._ready` and re-run a full warmup pass
    // forever.
    return cache._warmupTraversalComplete === true;
  }
  for (let i = 0; i < primitiveKeys.length; i++) {
    if (!defined(cache.primitives[primitiveKeys[i]]?.pipeline)) {
      return false;
    }
  }
  return true;
}

/**
 * Start or poll renderer-native preparation for a newly loaded standalone
 * model. Tile-owned and hidden models keep the plain resource-ready
 * contract: their visibility scheduler starts native work only on demand.
 *
 * The first call realizes immutable native geometry resources and kicks the
 * central asynchronous color-pipeline compile. While that promise is pending,
 * later calls are a constant-time poll. Once it resolves, one final warmup
 * call transfers the shared-cache result into each primitive cache. No draw
 * commands are emitted and no queue submission is performed here.
 */
function prepareWebGPUModel(
  model: ModelLike,
  frameState: CesiumFrameState,
): boolean {
  if (!model.show || defined(model._content)) {
    return true;
  }

  const context = frameState.context as unknown as ModelRenderContext;
  const decision = classifyWebGPUModelPreparationDemand(
    model,
    frameState,
    context,
  );
  if (decision.demand === WebGPUModelPreparationDemand.REJECTED) {
    return true;
  }

  // Standalone readiness polling can otherwise return `true` from an old
  // cache without ever entering updateWebGPUModel. Keep this after both the
  // hidden/tile fast return and the admission decision so rejected work still
  // performs no device read or cache teardown.
  disposeStaleWebGPUModelCache(
    model,
    context.device,
    context.resourceGeneration ?? 0,
  );

  if (areWebGPUModelColorPipelinesReady(model)) {
    return true;
  }
  const pending = model._webgpuCache?.pipelineCache?._pendingColorPipelines;
  if (defined(pending) && pending.size > 0) {
    return false;
  }

  updateWebGPUModel(model, frameState, true);
  return areWebGPUModelColorPipelinesReady(model);
}

export {
  applyCustomShaderTranslucency,
  areWebGPUModelColorPipelinesReady,
  createPackedMaterialUploadState,
  createGPUTextureFromReader,
  createMaterialTextures,
  ensurePrimitiveCache,
  getCurrentModelLightShadowMap,
  getModelCommandShadowFlags,
  getModelShadowCastLayout,
  getOrCreateModelCaptureCommands,
  getStyledTranslucentModelShadowFlags,
  hasMaterialGenerationChanged,
  getOrCreateMergedInstanceBindGroup,
  getOrCreateMergedMaterialBindGroup,
  getOrCreateModelIBLEntries,
  isModelShadowCastingActive,
  isModelShadowReceivingActive,
  packLightUniforms,
  packPunctualLights,
  preparePackedJointHistoryForFrame,
  resolvePreviousMatrixForFrame,
  resolveCustomShaderAlphaMode,
  refreshDeferredModelTextures,
  shouldPrepareModelCustomShaderResources,
  uploadPackedMaterialUniformsIfChanged,
  updateModelShadowCastUniform,
  prepareWebGPUModel,
  updateWebGPUModel,
  destroyWebGPUModelResources,
};
export default {
  prepareWebGPUModel,
  updateWebGPUModel,
  destroyWebGPUModelResources,
};
