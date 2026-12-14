/// <reference types="@webgpu/types" />
import { Cartesian3, defined, Matrix4, oneTimeWarning } from "@cesium/core";
import { computeReference2DPosition } from "../../Scene/Model/SceneMode2DPipelineStage.js";
import ColorBlendMode from "../../Scene/ColorBlendMode.js";
import SceneMode from "../../Scene/SceneMode.js";
import ModelSilhouettePipelineStage from "../../Scene/Model/ModelSilhouettePipelineStage.js";
import type WebGPUBuffer from "./WebGPUBuffer.js";
import type {
  ModelCameraBinding,
  ModelViewLightSlice,
} from "./WebGPUModelCameraArena.js";
import WebGPUModelPipelineCache from "./WebGPUModelPipelineCache.js";
import { createEffectsBindGroup } from "./WebGPUEffectsBindGroup.js";
import { isSceneWaterVolumeActive } from "./WebGPUSceneWaterVolume.js";
import {
  WebGPUModelPreparationDemand,
  classifyWebGPUModelPreparationDemand,
  consumeWebGPUModelPreparationAdmissionGap,
  getWebGPUModelPreparationStatistics,
  markWebGPUModelPreparationRejected,
  recordWebGPUModelPreparationDecision,
} from "./WebGPUModelPreparationAdmission.js";
import {
  isWebGPULogDepthActive,
  isWebGPUPickLogDepthActive,
} from "./WebGPULogDepth.js";
import {
  ensureModelCustomShaderResources,
  shouldPrepareModelCustomShaderResources,
} from "./WebGPUModelBuffersAndCustomShaders.js";
import { disposeWebGPUModelCache } from "./WebGPUModelCacheCleanup.js";
import {
  computeModel2DBoundingVolume,
  getOrCreateModelCaptureCommands,
  resolvePreviousMatrixForFrame,
  scratchProject2DWorldOrigin,
} from "./WebGPUModelCameraAndCapturePack.js";
import {
  disposeStaleWebGPUModelCache,
  subscribeWebGPUModelCacheInvalidation,
} from "./WebGPUModelMaterialTextures.js";
import {
  isModelSceneSHActive,
  syncModelSceneIBLSpecialization,
} from "./WebGPUModelIBLAndInstanceBindGroups.js";
import {
  getCurrentModelLightShadowMap,
  getModelCommandShadowFlags,
  getStyledTranslucentModelShadowFlags,
  isModelShadowCastingActive,
  isModelShadowPassActive,
  isModelShadowReceivingActive,
  upsertModelCapturePublishEntry,
} from "./WebGPUModelShadowAndCaptureHelpers.js";
import type {
  CaptureRecord,
  ModelDrawCommand,
  ModelFramePreparationWork,
  ModelFrameSetupState,
  ModelLike,
  ModelRenderContext,
  ModelWebGPUCache,
  PipelineCacheLike,
  SceneCaptureModelsLike,
} from "./WebGPUModelTypes.js";

const SHARED_MODEL_EFFECTS_OWNER = Object.freeze({});

interface SharedModelEffectsCacheEntry {
  frameNumber: number;
  device: GPUDevice;
  shadowMap: unknown;
  csmParamsBuffer: unknown;
  csmCascadeArrayView: unknown;
  csmPcfRadius: number;
  edgesReady: boolean;
  edgesHasFeatureId: boolean;
  clusteredLighting: unknown;
  clippingPlanes: unknown;
  clippingPolygons: unknown;
  fxRes: ReturnType<typeof createEffectsBindGroup>;
}

const sharedModelEffectsByContext = new WeakMap<
  object,
  SharedModelEffectsCacheEntry
>();

export function setupWebGPUModelFrame(
  model: ModelLike,
  frameState: CesiumFrameState,
  pipelineWarmupOnly: boolean,
): ModelFrameSetupState | null {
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
    return null;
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
  let customShaderUnsupported = false;
  if (shouldPrepareModelCustomShaderResources(model, cache)) {
    if (defined(preparationWork)) {
      preparationWork.customShaderPreparations++;
    }
    customShaderUnsupported =
      ensureModelCustomShaderResources(device, model, cache, pipelineCache) ===
      "failed";
  } else if (defined(model.customShader)) {
    customShaderUnsupported = true;
  }
  // Permanent user-facing warning (not pragma-stripped): an unsupported GLSL
  // CustomShader (e.g. vertex-only or unsupported built-ins) produces no
  // shader effect on WebGPU unless native WGSL text is supplied.
  if (customShaderUnsupported) {
    oneTimeWarning(
      "WebGPUModel.customShader",
      "Model.customShader GLSL could not be transpiled for WebGPU and was ignored. Supply wgslFragmentShaderText / wgslVertexShaderText for full customShader support on WebGPU.",
    );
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
  const waterSceneVolumeFlipped =
    pipelineCache.maybeUpdateForWaterSceneVolume?.(
      isSceneWaterVolumeActive(frameState),
    ) === true;
  const sceneIBLFlipped = syncModelSceneIBLSpecialization(
    pipelineCache,
    isModelSceneSHActive(model),
  );
  const hasModelClipping = Boolean(
    (model._clippingPlanes !== undefined &&
      model._clippingPlanes !== null &&
      model._clippingPlanes.enabled &&
      model._clippingPlanes.length !== 0) ||
    (model._clippingPolygons !== undefined &&
      model._clippingPolygons !== null &&
      model._clippingPolygons.enabled &&
      model._clippingPolygons.length !== 0),
  );
  let hasModelBatchDiscard = false;
  if (defined(model.featureTables) && model.featureTables.length > 0) {
    for (let fti = 0; fti < model.featureTables.length; fti++) {
      const bt = model.featureTables[fti]?._batchTexture;
      if (
        bt &&
        ((bt._translucentFeaturesLength ?? 0) > 0 ||
          (bt._hiddenFeaturesLength ?? 0) > 0 ||
          defined(
            bt.batchTexture?._source ??
              bt.batchTexture?.source ??
              bt.batchTexture?._image,
          ))
      ) {
        hasModelBatchDiscard = true;
        break;
      }
    }
  } else {
    const contentBt = (
      model._content as
        | {
            batchTable?: {
              _batchTexture?: {
                _translucentFeaturesLength?: number;
                _hiddenFeaturesLength?: number;
                batchTexture?: {
                  _source?: unknown;
                  source?: unknown;
                  _image?: unknown;
                };
              };
            };
          }
        | undefined
    )?.batchTable?._batchTexture;
    if (defined(contentBt)) {
      hasModelBatchDiscard =
        (contentBt._translucentFeaturesLength ?? 0) > 0 ||
        (contentBt._hiddenFeaturesLength ?? 0) > 0 ||
        defined(
          contentBt.batchTexture?._source ??
            contentBt.batchTexture?.source ??
            contentBt.batchTexture?._image,
        );
    }
  }
  const discardGuardsFlipped =
    pipelineCache.maybeUpdateForDiscardGuards?.(
      hasModelClipping,
      hasModelBatchDiscard,
    ) === true;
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
  const silhouetteColorCommands: ModelDrawCommand[] = [];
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
    silhouetteFlipped ||
    waterSceneVolumeFlipped ||
    sceneIBLFlipped ||
    discardGuardsFlipped;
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
  // One effects bind group is shared between models only for a context
  // created with `sharedModelEffectsBindGroup`. Without it every model
  // prepares its own, owned by the model.
  const canShareSceneEffects =
    defined(ctx) &&
    (
      ctx as unknown as {
        _options?: { sharedModelEffectsBindGroup?: boolean };
      }
    )._options?.sharedModelEffectsBindGroup === true;
  if (defined(preparationWork)) {
    preparationWork.effectsPreparations++;
  }
  let fxRes: ReturnType<typeof createEffectsBindGroup>;
  const csmParamsBuf = csmBinding?.paramsBuffer;
  const csmCascadeView = csmBinding?.cascadeArrayView;
  const csmPcf = csmBinding?.pcfRadius ?? 0;
  const edgesHasFeat = edgesPayload?.hasFeatureId === true;
  if (canShareSceneEffects) {
    const cached = sharedModelEffectsByContext.get(ctx as object);
    if (
      cached &&
      cached.frameNumber === frameState.frameNumber &&
      cached.device === device &&
      cached.shadowMap === receiveShadowMap &&
      cached.csmParamsBuffer === csmParamsBuf &&
      cached.csmCascadeArrayView === csmCascadeView &&
      cached.csmPcfRadius === csmPcf &&
      cached.edgesReady === edgesReady &&
      cached.edgesHasFeatureId === edgesHasFeat &&
      cached.clusteredLighting === effectsOptions.clusteredLighting &&
      cached.clippingPlanes === effectsOptions.clippingPlanes &&
      cached.clippingPolygons === effectsOptions.clippingPolygons
    ) {
      fxRes = cached.fxRes;
    } else {
      effectsOptions.owner = (effectsOptions.clippingPolygons ??
        effectsOptions.clippingPlanes ??
        SHARED_MODEL_EFFECTS_OWNER) as unknown as ModelLike;
      fxRes = createEffectsBindGroup(device, frameState, effectsOptions);
      sharedModelEffectsByContext.set(ctx as object, {
        frameNumber: frameState.frameNumber,
        device,
        shadowMap: receiveShadowMap,
        csmParamsBuffer: csmParamsBuf,
        csmCascadeArrayView: csmCascadeView,
        csmPcfRadius: csmPcf,
        edgesReady,
        edgesHasFeatureId: edgesHasFeat,
        clusteredLighting: effectsOptions.clusteredLighting,
        clippingPlanes: effectsOptions.clippingPlanes,
        clippingPolygons: effectsOptions.clippingPolygons,
        fxRes,
      });
    }
  } else {
    fxRes = createEffectsBindGroup(device, frameState, effectsOptions);
  }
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
    return null;
  }

  const runtimeNodes = sceneGraph._runtimeNodes;
  // This memo is set only at the first emitted identity-node command.
  // Transformed tile-owned nodes bind their own node camera block and never
  // realize or pack the unused model-level block.
  const rootCameraPreparedThisFrame = false;
  // The model-level camera binding for this update. Deliberately an
  // update-scoped local rather than a cache field: an arena slice belongs to
  // one allocation epoch, so persisting it would let a later frame bind bytes
  // the ring has already handed to someone else.
  // eslint-disable-next-line no-unassigned-vars
  let rootCameraBinding: ModelCameraBinding | undefined;
  // The single light block this model and view share, under the same
  // update-scoped-local rule and the same lazy realization as the camera
  // above: a model whose primitives all skip — pipelines still cooking, or a
  // warmup-only pass — never packs or stages it. Every camera acquisition of
  // this update pairs with this exact slice.
  // eslint-disable-next-line no-unassigned-vars
  let modelLightSlice: ModelViewLightSlice | undefined;
  // Shadow transform buffers are demand-created at the first emitted caster.
  // Identity-transform nodes share the model host; this per-update memo avoids
  // even repacking/comparing that host when a model has several identity nodes.
  const rootShadowCastUniformReady = false;
  // eslint-disable-next-line no-unassigned-vars
  let rootShadowCastModelUB: WebGPUBuffer | undefined;

  return {
    model,
    frameState,
    pipelineWarmupOnly,
    context,
    resetTemporalHistory,
    preparationWork: preparationWork as ModelFramePreparationWork | undefined,
    commandListStart,
    commandList,
    device,
    cache,
    enqueueMip,
    pipelineCache,
    captureRecords,
    isClassifier,
    colorShadowFlags,
    nonColorShadowFlags,
    styledTranslucentShadowFlags,
    shadowCastingActive,
    shadowCameraPositionWC,
    modelSplitDirection,
    modelSplitPositionPx,
    modelColor,
    modelHasColor,
    modelColorBlend,
    modelHasSilhouette,
    silhouetteStencilRef,
    silhouetteExpandX,
    silhouetteExpandY,
    silhouetteTranslucent,
    silhouetteColorCommands,
    projectTo2DActive,
    modelMatrix,
    commandBoundingVolume,
    idlDuplicateActive,
    idlShiftAmount2D,
    runtimeNodes,
    rootCameraPreparedThisFrame,
    rootCameraBinding,
    modelLightSlice,
    rootShadowCastUniformReady,
    rootShadowCastModelUB,
  };
}
