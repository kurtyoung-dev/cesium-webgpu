/// <reference types="@webgpu/types" />
import {
  clampToPickFormat,
  createCapturePipeline,
  createClassificationPipeline,
  createPickHoverPipeline,
  createPickMetadataPipeline,
  createPickPrecisePass1Pipeline,
  createPickPrecisePass2Pipeline,
  createVelocityPipeline,
} from "./WebGPUModelDerivedPipelineBuilders.js";
import {
  computeKey,
  topologyVariantKey,
} from "./WebGPUModelMaterialBGLAndSamplers.js";
import type WebGPUModelPipelineCache from "./WebGPUModelPipelineCache.js";
import {
  ALPHA_BLEND,
  createPipeline,
  createSilhouetteColorPipeline,
  createSilhouetteModelPipeline,
} from "./WebGPUModelVertexAndColorBuilders.js";
import { ShaderDefine } from "./WebGPUShaderDefines.js";

/**
 * Minimal shape of the `context` object read by
 * {@link WebGPUModelPipelineCache#maybeUpdateForSceneFormat}.
 * @private
 */
export interface SceneFormatContext {
  _scenePipelineFormatGeneration?: number;
  scenePipelineFormat?: GPUTextureFormat;
  /** The context's byte-object-ID pick attachment authority, from
   *  `WebGPUContext.pickPipelineFormat`. */
  pickPipelineFormat?: GPUTextureFormat;
  _msaaSamples?: number;
}

/**
 * Mirrors the renderer-wide log depth master switch each frame. When the flag
 * flips, every pipeline map is wiped, because the cached pipelines reference
 * modules compiled with the wrong LOG_DEPTH state, and the eagerly-built
 * module fields are refreshed. This is a cheap boolean compare on the steady
 * path; the wipe only fires on a flip.
 *
 * @param {boolean} active isWebGPULogDepthActive(context, frameState)
 * @returns {boolean} true when the flag flipped this call (callers use
 *   this to drop per-primitive direct pipeline references, mirroring
 *   the scene-format-generation invalidation).
 */
export function updateModelLogDepth(
  this: WebGPUModelPipelineCache,
  active: boolean,
) {
  const enabled = active === true;
  if (this._logDepthEnabled === enabled) {
    return false;
  }
  this._logDepthEnabled = enabled;
  this._lifecycleEpoch++;
  this._pipelines.clear();
  // Drop in-flight colour async compiles too. Their descriptors baked the
  // now-stale format and mode; the `.then` also carries a
  // scene-format-generation guard so a stale resolve never writes back.
  this._pendingColorPipelines.clear();
  this._pickPipelines.clear();
  this._snapPipelines.clear();
  this._depthWritePipelines.clear();
  this._velocityPipelines.clear();
  this._classificationPipelines.clear();
  // Silhouette variants bake the same module /
  // format / sample-count state as the colour pipeline; wipe together.
  this._silhouetteModelPipelines.clear();
  this._silhouetteColorPipelines.clear();
  this._pickHoverPipelines.clear();
  this._pickPrecisePass1Pipelines.clear();
  this._pickPrecisePass2Pipelines.clear();
  // Metadata-pick pipelines bake the depth format and sample count too.
  this._pickMetadataPipelines.clear();
  // Refresh the eager compatibility module fields so legacy callers
  // never see a stale-variant module after a flip.
  this._shaderModule_basic = this._getOrCreateShaderModule(0);
  this._shaderModule = this._getOrCreateShaderModule(
    ShaderDefine.MODEL_HAS_KHR_TEXTURES,
  );
  return true;
}

/**
 * Mirrors the separate pick-fleet master switch
 * (`context._pickLogDepthWriteEnabled`) each frame. It follows the structure
 * of `maybeUpdateForLogDepth`, but is scoped to the pick pipelines:
 *
 *   - It wipes the pick pipeline maps and nothing else: `_pickPipelines`,
 *     `_pickHoverPipelines`, `_pickMetadataPipelines`, and the two BLEND
 *     precise-pass maps whose pipelines reuse `fragmentPickMain`. Those
 *     cached pipelines reference a module compiled with the wrong pick-log
 *     state, so a flip has to rebuild them; the module cache serves the
 *     correct variant because the LOG_DEPTH bit is part of
 *     `effectiveDefines` via the `pickLogOverride` argument.
 *   - It leaves the colour, velocity, classification, capture and silhouette
 *     maps alone, along with the eager `_shaderModule*` fields, since those
 *     follow the scene `_logDepthEnabled` and are unaffected by the pick
 *     switch.
 *
 * With the switch off, its default, the pick modules carry no LOG_DEPTH
 * define and the pick pipelines stay hyperbolic; a flip to true converts the
 * whole fleet together.
 *
 * @param {boolean} active isWebGPUPickLogDepthActive(context, frameState)
 * @returns {boolean} true when the flag flipped this call (the renderer uses
 *   this to drop per-primitive direct pick-pipeline references).
 */
export function updateModelPickLogDepth(
  this: WebGPUModelPipelineCache,
  active: boolean,
) {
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

/**
 * Mirrors `model.splitDirection !== NONE` each
 * frame (the maybeUpdateForLogDepth pattern). When the flag flips, wipe
 * every pipeline map (cached pipelines reference modules compiled with
 * the wrong MODEL_SPLIT_ENABLED state) and refresh the eagerly-built
 * module fields. Cheap boolean compare on the steady path.
 *
 * @param {boolean} active model.splitDirection !== SplitDirection.NONE
 * @returns {boolean} true when the flag flipped this call (callers use
 *   this to drop per-primitive direct pipeline references, mirroring
 *   the scene-format-generation invalidation).
 */
export function updateModelSplit(
  this: WebGPUModelPipelineCache,
  active: boolean,
) {
  const enabled = active === true;
  if (this._splitEnabled === enabled) {
    return false;
  }
  this._splitEnabled = enabled;
  this._lifecycleEpoch++;
  this._pipelines.clear();
  // Drop in-flight colour async compiles too. Their descriptors baked the
  // now-stale format and mode; the `.then` also carries a
  // scene-format-generation guard so a stale resolve never writes back.
  this._pendingColorPipelines.clear();
  this._pickPipelines.clear();
  this._snapPipelines.clear();
  this._depthWritePipelines.clear();
  this._velocityPipelines.clear();
  this._classificationPipelines.clear();
  // Silhouette variants bake the same module /
  // format / sample-count state as the colour pipeline; wipe together.
  this._silhouetteModelPipelines.clear();
  this._silhouetteColorPipelines.clear();
  this._pickHoverPipelines.clear();
  this._pickPrecisePass1Pipelines.clear();
  this._pickPrecisePass2Pipelines.clear();
  this._pickMetadataPipelines.clear();
  // Refresh the eager compatibility module fields so legacy callers
  // never see a stale-variant module after a flip.
  this._shaderModule_basic = this._getOrCreateShaderModule(0);
  this._shaderModule = this._getOrCreateShaderModule(
    ShaderDefine.MODEL_HAS_KHR_TEXTURES,
  );
  return true;
}

/**
 * Mirrors `defined(model.color)` each frame (the
 * maybeUpdateForSplit pattern). When the flag flips, wipe every pipeline
 * map (cached pipelines reference modules compiled with the wrong
 * MODEL_HAS_COLOR state) and refresh the eagerly-built module fields.
 * Cheap boolean compare on the steady path.
 *
 * @param {boolean} active defined(model.color)
 * @returns {boolean} true when the flag flipped this call (callers use
 *   this to drop per-primitive direct pipeline references, mirroring
 *   the scene-format-generation invalidation).
 */
export function updateModelColorFlag(
  this: WebGPUModelPipelineCache,
  active: boolean,
) {
  const enabled = active === true;
  if (this._modelColorEnabled === enabled) {
    return false;
  }
  this._modelColorEnabled = enabled;
  this._lifecycleEpoch++;
  this._pipelines.clear();
  // Drop in-flight colour async compiles too. Their descriptors baked the
  // now-stale format and mode; the `.then` also carries a
  // scene-format-generation guard so a stale resolve never writes back.
  this._pendingColorPipelines.clear();
  this._pickPipelines.clear();
  this._snapPipelines.clear();
  this._depthWritePipelines.clear();
  this._velocityPipelines.clear();
  this._classificationPipelines.clear();
  // Silhouette variants bake the same module /
  // format / sample-count state as the colour pipeline; wipe together.
  this._silhouetteModelPipelines.clear();
  this._silhouetteColorPipelines.clear();
  this._pickHoverPipelines.clear();
  this._pickPrecisePass1Pipelines.clear();
  this._pickPrecisePass2Pipelines.clear();
  this._pickMetadataPipelines.clear();
  // Refresh the eager compatibility module fields so legacy callers
  // never see a stale-variant module after a flip.
  this._shaderModule_basic = this._getOrCreateShaderModule(0);
  this._shaderModule = this._getOrCreateShaderModule(
    ShaderDefine.MODEL_HAS_KHR_TEXTURES,
  );
  return true;
}

/**
 * Mirrors the WebGL `Model.hasSilhouette()`
 * predicate each frame (the maybeUpdateForModelColor pattern). When the
 * flag flips, wipe every pipeline map (cached pipelines reference
 * modules compiled with the wrong MODEL_SILHOUETTE state) and refresh
 * the eagerly-built module fields. Cheap boolean compare on the steady
 * path.
 *
 * @param {boolean} active silhouetteSize > 0 && silhouetteColor.alpha > 0
 *   && !defined(model.classificationType)
 * @returns {boolean} true when the flag flipped this call (callers use
 *   this to drop per-primitive direct pipeline references, mirroring
 *   the scene-format-generation invalidation).
 */
export function updateModelSilhouette(
  this: WebGPUModelPipelineCache,
  active: boolean,
) {
  const enabled = active === true;
  if (this._silhouetteEnabled === enabled) {
    return false;
  }
  this._silhouetteEnabled = enabled;
  this._lifecycleEpoch++;
  this._pipelines.clear();
  // Drop in-flight colour async compiles too. Their descriptors baked the
  // now-stale format and mode; the `.then` also carries a
  // scene-format-generation guard so a stale resolve never writes back.
  this._pendingColorPipelines.clear();
  this._pickPipelines.clear();
  this._snapPipelines.clear();
  this._depthWritePipelines.clear();
  this._velocityPipelines.clear();
  this._classificationPipelines.clear();
  this._silhouetteModelPipelines.clear();
  this._silhouetteColorPipelines.clear();
  this._pickHoverPipelines.clear();
  this._pickPrecisePass1Pipelines.clear();
  this._pickPrecisePass2Pipelines.clear();
  this._pickMetadataPipelines.clear();
  // Refresh the eager compatibility module fields so legacy callers
  // never see a stale-variant module after a flip.
  this._shaderModule_basic = this._getOrCreateShaderModule(0);
  this._shaderModule = this._getOrCreateShaderModule(
    ShaderDefine.MODEL_HAS_KHR_TEXTURES,
  );
  return true;
}

/**
 * Invalidates cached pipelines when the scene pipeline format generation has
 * changed, as an HDR or MSAA toggle does. It updates `_presentationFormat` to
 * the new scene-pipeline format so newly created pipelines target the right
 * fragment-output format.
 *
 * The model renderer's update calls this once per frame, before any
 * `getPipeline`, `getPickPipeline` or `getVelocityPipeline` lookup. It is a
 * cheap reference compare; only the first frame after a format change pays
 * for the cache wipe.
 *
 * @param {object} context WebGPUContext
 */
export function updateModelSceneFormat(
  this: WebGPUModelPipelineCache,
  context: SceneFormatContext,
) {
  const generation = context._scenePipelineFormatGeneration ?? 0;
  if (this._sceneFormatGeneration === generation) {
    return;
  }
  this._sceneFormatGeneration = generation;
  const newFormat = context.scenePipelineFormat ?? this._presentationFormat;
  if (newFormat !== this._presentationFormat) {
    this._presentationFormat = newFormat;
  }
  // Mirror the context's pick-format authority alongside the scene format;
  // the wipe below drops every pick-family pipeline built against the
  // previous format.
  this._pickFormat = context.pickPipelineFormat ?? clampToPickFormat(newFormat);
  // Read the current MSAA sample count so newly-created pipelines bake the
  // matching multisample state. The wipe below covers the
  // previous-generation pipelines that had the old sample count baked in.
  this._sampleCount = context._msaaSamples ?? 1;
  this._lifecycleEpoch++;
  // Wipe all cached pipelines so the next lookup creates fresh
  // entries against the current `_presentationFormat`. The cached
  // pipelines themselves aren't `destroy()`-ed (WebGPU has no
  // pipeline destroy) — releasing the Map references is enough
  // for the JS GC to collect them once any in-flight commands
  // referencing them complete.
  this._pipelines.clear();
  // Drop in-flight colour async compiles too. Their descriptors baked the
  // now-stale format and mode; the `.then` also carries a
  // scene-format-generation guard so a stale resolve never writes back.
  this._pendingColorPipelines.clear();
  this._pickPipelines.clear();
  this._snapPipelines.clear();
  this._depthWritePipelines.clear();
  this._velocityPipelines.clear();
  this._classificationPipelines.clear();
  // Silhouette variants bake the same module /
  // format / sample-count state as the colour pipeline; wipe together.
  this._silhouetteModelPipelines.clear();
  this._silhouetteColorPipelines.clear();
  // The translucent-pick pipelines also wipe on a format change.
  this._pickHoverPipelines.clear();
  this._pickPrecisePass1Pipelines.clear();
  this._pickPrecisePass2Pipelines.clear();
  // Metadata-pick pipelines bake the presentation format too.
  this._pickMetadataPipelines.clear();
}

/**
 * Gets or creates a depth-write variant of the colour pipeline for
 * translucent 3D-tile commands tagged with
 * `depthForTranslucentClassification`. The variant differs from the standard
 * pipeline only in that `depthWriteEnabled = true` is forced even for
 * `ALPHA_BLEND`. It is used by `WebGPUDrawCommand.execute()`
 * when the flag is set so flagged tiles populate the scene framebuffer's
 * depth attachment, letting the stencil-based GroundPrimitive classifier
 * clip its volumes against the tile surface instead of the globe behind it.
 *
 * @param {number} alphaMode - 0=OPAQUE, 1=MASK, 2=BLEND
 * @param {boolean} doubleSided
 * @param {number} [materialDefines=0] See
 *   {@link WebGPUModelPipelineCache#getPipeline}.
 * @returns {GPURenderPipeline}
 */
export function getDepthWriteModelPipeline(
  this: WebGPUModelPipelineCache,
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
  let pipeline = this._depthWritePipelines.get(key);
  if (pipeline) {
    return pipeline;
  }

  const hasTexCoord1 = (md & ShaderDefine.MODEL_HAS_TEXCOORD_1) !== 0;
  const hasFeatureId0 = (md & ShaderDefine.MODEL_HAS_FEATURE_ID_0) !== 0;
  // The metadata vertex slot 9 variant; mode 2 is the widened MAT3/MAT4
  // transport.
  const metadataSlotMode = this._metadataSlotMode(md);
  // The depth-write variant draws into the same scene-framebuffer MRT targets
  // as `getPipeline`, because `createPipeline` with `forceDepthWrite=true`
  // only flips `depthWriteEnabled`, so the flat-magenta error pipeline is a
  // valid drop-in here too. The create is wrapped in the validation error
  // scope and swaps to magenta on failure, mirroring `getPipeline`.
  const validationEpoch = this._lifecycleEpoch;
  this._device.pushErrorScope("validation");
  pipeline = createPipeline(
    this._device,
    this._getOrCreateShaderModule(md),
    this._getOrCreatePipelineLayout(md),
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
  );
  this._device.popErrorScope().then((error) => {
    if (error && this._lifecycleEpoch === validationEpoch) {
      console.error(
        `[CesiumJS:webgpu] Model PBR depth-write pipeline creation failed (${error.message}); substituting flat-magenta error pipeline`,
      );
      this._depthWritePipelines.set(
        key,
        this._getOrCreateErrorPipeline(md, topology),
      );
      this._errorSwapGeneration++;
    }
  });
  this._depthWritePipelines.set(key, pipeline);
  return pipeline;
}

/**
 * Gets or creates the silhouette model pass, the
 * base stencil-write pipeline variant, for the given material configuration.
 * See {@link createSilhouetteModelPipeline}. It is requested only when the
 * per-model silhouette flag is active, so the module already carries the
 * MODEL_SILHOUETTE define.
 *
 * @param {number} alphaMode - 0=OPAQUE, 1=MASK, 2=BLEND
 * @param {boolean} doubleSided
 * @param {number} [materialDefines=0] see
 *   {@link WebGPUModelPipelineCache#getPipeline}.
 * @param {boolean} [invisible=false] WebGL `model.isInvisible()` —
 *   zero color writeMask (stencil-only draw).
 * @returns {GPURenderPipeline}
 */
export function getSilhouetteModelVariantPipeline(
  this: WebGPUModelPipelineCache,
  alphaMode: number,
  doubleSided: boolean,
  materialDefines: number,
  invisible?: boolean,
) {
  const md = this._normalizeMaterialDefines(materialDefines);
  const topology = this._primitiveTopology;
  const key = this._metadataVariantKey(
    topologyVariantKey(
      `${computeKey(alphaMode, doubleSided, md)}:${invisible === true ? 1 : 0}`,
      topology,
    ),
    md,
  );
  let pipeline = this._silhouetteModelPipelines.get(key);
  if (pipeline) {
    return pipeline;
  }
  const hasTexCoord1 = (md & ShaderDefine.MODEL_HAS_TEXCOORD_1) !== 0;
  const hasFeatureId0 = (md & ShaderDefine.MODEL_HAS_FEATURE_ID_0) !== 0;
  const metadataSlotMode = this._metadataSlotMode(md);
  // Same MRT targets and layout as `getPipeline`, so the flat-magenta error
  // pipeline is a valid drop-in here too.
  const validationEpoch = this._lifecycleEpoch;
  this._device.pushErrorScope("validation");
  pipeline = createSilhouetteModelPipeline(
    this._device,
    this._getOrCreateShaderModule(md),
    this._getOrCreatePipelineLayout(md),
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
  );
  this._device.popErrorScope().then((error) => {
    if (error && this._lifecycleEpoch === validationEpoch) {
      console.error(
        `[CesiumJS:webgpu] Model silhouette-model pipeline creation failed (${error.message}); substituting flat-magenta error pipeline`,
      );
      this._silhouetteModelPipelines.set(
        key,
        this._getOrCreateErrorPipeline(md, topology),
      );
      this._errorSwapGeneration++;
    }
  });
  this._silhouetteModelPipelines.set(key, pipeline);
  return pipeline;
}

/**
 * Gets or creates the silhouette colour pass, the
 * stencil not-equal inflate and rim pipeline variant. See
 * {@link createSilhouetteColorPipeline}.
 *
 * @param {number} alphaMode - 0=OPAQUE, 1=MASK, 2=BLEND
 * @param {boolean} doubleSided (unused for cull — the colour pass
 *   always disables culling — but kept in the key so it pairs 1:1
 *   with the base variant identity)
 * @param {number} [materialDefines=0] see
 *   {@link WebGPUModelPipelineCache#getPipeline}.
 * @param {boolean} [translucent=false] command pass is TRANSLUCENT or
 *   `silhouetteColor.alpha < 1` — adds alpha blend + disables depth
 *   write (WebGL derived-state parity).
 * @returns {GPURenderPipeline}
 */
export function getSilhouetteColorVariantPipeline(
  this: WebGPUModelPipelineCache,
  alphaMode: number,
  doubleSided: boolean,
  materialDefines: number,
  translucent?: boolean,
) {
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
  const validationEpoch = this._lifecycleEpoch;
  this._device.pushErrorScope("validation");
  pipeline = createSilhouetteColorPipeline(
    this._device,
    this._getOrCreateShaderModule(md),
    this._getOrCreatePipelineLayout(md),
    this._presentationFormat,
    this._depthFormat,
    alphaMode,
    hasTexCoord1,
    hasFeatureId0,
    this._sampleCount,
    metadataSlotMode,
    translucent === true,
    topology,
  );
  this._device.popErrorScope().then((error) => {
    if (error && this._lifecycleEpoch === validationEpoch) {
      console.error(
        `[CesiumJS:webgpu] Model silhouette-color pipeline creation failed (${error.message}); substituting flat-magenta error pipeline`,
      );
      this._silhouetteColorPipelines.set(
        key,
        this._getOrCreateErrorPipeline(md, topology),
      );
      this._errorSwapGeneration++;
    }
  });
  this._silhouetteColorPipelines.set(key, pipeline);
  return pipeline;
}

/**
 * Gets or creates a metadata-pick pipeline for `scene.pickMetadata`. It
 * shares the layout, vertex stage, vertex buffers and bind groups of the
 * colour and pick pipelines; only the fragment entry differs, being
 * `fragmentPickMetadataMain`, which writes the picked property's components
 * into the pick framebuffer's RGBA8 target. The module is fetched with the
 * METADATA_PICKING_ENABLED bit folded into the raw `materialDefines` so
 * `_getOrCreateShaderModule` compiles that entry together with the generated
 * `metadataPickingStage` chunk the renderer set via `setMetadataPickWGSL`
 * immediately before this call.
 *
 * It is keyed by `(alphaMode, doubleSided, materialDefines)` crossed with the
 * picked-property class hash, so re-picking a different property builds a
 * distinct pipeline and module rather than serving a stale one.
 *
 * @param {number} alphaMode 0=OPAQUE, 1=MASK, 2=BLEND
 * @param {boolean} doubleSided
 * @param {number} materialDefines see {@link WebGPUModelPipelineCache#getPipeline}
 * @returns {GPURenderPipeline}
 */
export function getPickMetadataVariantPipeline(
  this: WebGPUModelPipelineCache,
  alphaMode: number,
  doubleSided: boolean,
  materialDefines: number,
) {
  const md = this._normalizeMaterialDefines(materialDefines);
  // Fold in the picked-property hash so a different picked property (same
  // material variant) doesn't collide on the cache key.
  const topology = this._primitiveTopology;
  const key = this._metadataVariantKey(
    topologyVariantKey(
      `${computeKey(alphaMode, doubleSided, md)}_${
        this._metadataPickClassHash >>> 0
      }`,
      topology,
    ),
    md,
  );
  let pipeline = this._pickMetadataPipelines.get(key);
  if (pipeline) {
    return pipeline;
  }
  // The module compiles `fragmentPickMetadataMain` only when the pick bit is
  // present in the raw arg (it's stripped from `md` but preserved in the
  // module fetch — see `_getOrCreateShaderModule`).
  // Fold the pick-fleet LOG_DEPTH override in alongside the metadata-pick bit
  // so the metadata-pick module's log state follows the pick switch rather
  // than the scene `_logDepthEnabled`.
  const pickModule = this._getOrCreateShaderModule(
    (md | ShaderDefine.METADATA_PICKING_ENABLED) >>> 0,
    this._pickLogDepthEnabled,
  );
  pipeline = createPickMetadataPipeline(
    this._device,
    pickModule,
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
  this._pickMetadataPipelines.set(key, pipeline);
  return pipeline;
}

/**
 * The hover-pick pipeline. For OPAQUE and MASK alpha modes this delegates to
 * `getPickPipeline` and is identical to it. For BLEND it returns a variant
 * that uses `fragmentPickHoverMain`, a stochastic dither alpha-test, with
 * `depthWriteEnabled: true` so translucent fragments compete on the standard
 * depth test once dither has discarded most of them.
 *
 * It stays within a hover's per-frame budget: a single pass, the same
 * render-pass setup cost as the default pick pipeline, and no MRT. It is used
 * by `Scene.pickHover()`.
 *
 * @param {number} alphaMode 0=OPAQUE, 1=MASK, 2=BLEND
 * @param {boolean} doubleSided
 * @param {number} [materialDefines=0]
 * @returns {GPURenderPipeline}
 */
export function getPickHoverVariantPipeline(
  this: WebGPUModelPipelineCache,
  alphaMode: number,
  doubleSided: boolean,
  materialDefines: number,
) {
  if (alphaMode !== ALPHA_BLEND) {
    // OPAQUE and MASK don't need dither — reuse the default pick pipeline.
    return this.getPickPipeline(alphaMode, doubleSided, materialDefines);
  }
  const md = this._normalizeMaterialDefines(materialDefines);
  const topology = this._primitiveTopology;
  const key = this._metadataVariantKey(
    topologyVariantKey(computeKey(alphaMode, doubleSided, md), topology),
    md,
  );
  let pipeline = this._pickHoverPipelines.get(key);
  if (pipeline) {
    return pipeline;
  }
  pipeline = createPickHoverPipeline(
    this._device,
    // The pick-gated module.
    this._getOrCreateShaderModule(md, this._pickLogDepthEnabled),
    this._getOrCreatePipelineLayout(md),
    // The authoritative pick target format.
    this._pickFormat,
    this._depthFormat,
    doubleSided,
    (md & ShaderDefine.MODEL_HAS_TEXCOORD_1) !== 0,
    (md & ShaderDefine.MODEL_HAS_FEATURE_ID_0) !== 0,
    this._metadataSlotMode(md),
    topology,
    this._pickLogDepthEnabled,
  );
  this._pickHoverPipelines.set(key, pipeline);
  return pipeline;
}

/**
 * The precise-pick depth pre-pass, pass 1. For OPAQUE and MASK alpha modes
 * this delegates to `getPickPipeline` and is identical to it, since a single
 * pass suffices. For BLEND it returns a variant that writes depth and stencil
 * but no colour (`colorWriteMask: 0`), so pass 2 can identify the
 * geometrically closest translucent fragment per pixel.
 *
 * @param {number} alphaMode 0=OPAQUE, 1=MASK, 2=BLEND
 * @param {boolean} doubleSided
 * @param {number} [materialDefines=0]
 * @returns {GPURenderPipeline}
 */
export function getPickPrecisePass1VariantPipeline(
  this: WebGPUModelPipelineCache,
  alphaMode: number,
  doubleSided: boolean,
  materialDefines: number,
) {
  if (alphaMode !== ALPHA_BLEND) {
    return this.getPickPipeline(alphaMode, doubleSided, materialDefines);
  }
  const md = this._normalizeMaterialDefines(materialDefines);
  const topology = this._primitiveTopology;
  const key = this._metadataVariantKey(
    topologyVariantKey(computeKey(alphaMode, doubleSided, md), topology),
    md,
  );
  let pipeline = this._pickPrecisePass1Pipelines.get(key);
  if (pipeline) {
    return pipeline;
  }
  pipeline = createPickPrecisePass1Pipeline(
    this._device,
    // This pass reuses `fragmentPickMain`, so it has to fetch the same
    // pick-gated module `getPickPipeline` does. The scene-log module, whose
    // LOG_DEPTH is on by default, would otherwise make `fragmentPickMain`
    // write log frag_depth even while the pick switch is off.
    this._getOrCreateShaderModule(md, this._pickLogDepthEnabled),
    this._getOrCreatePipelineLayout(md),
    // The authoritative pick target format.
    this._pickFormat,
    this._depthFormat,
    doubleSided,
    (md & ShaderDefine.MODEL_HAS_TEXCOORD_1) !== 0,
    (md & ShaderDefine.MODEL_HAS_FEATURE_ID_0) !== 0,
    this._metadataSlotMode(md),
    topology,
    this._pickLogDepthEnabled,
  );
  this._pickPrecisePass1Pipelines.set(key, pipeline);
  return pipeline;
}

/**
 * The precise-pick colour pass, pass 2, which depth-tests `equal`. It applies
 * to BLEND only; OPAQUE and MASK have no pass 2, because the single-pass pick
 * handles them. Returns null for non-BLEND so the renderer can skip pass-2
 * emission.
 *
 * @param {number} alphaMode 0=OPAQUE, 1=MASK, 2=BLEND
 * @param {boolean} doubleSided
 * @param {number} [materialDefines=0]
 * @returns {GPURenderPipeline|null}
 */
export function getPickPrecisePass2VariantPipeline(
  this: WebGPUModelPipelineCache,
  alphaMode: number,
  doubleSided: boolean,
  materialDefines: number,
) {
  if (alphaMode !== ALPHA_BLEND) {
    return null;
  }
  const md = this._normalizeMaterialDefines(materialDefines);
  const topology = this._primitiveTopology;
  const key = this._metadataVariantKey(
    topologyVariantKey(computeKey(alphaMode, doubleSided, md), topology),
    md,
  );
  let pipeline = this._pickPrecisePass2Pipelines.get(key);
  if (pipeline) {
    return pipeline;
  }
  pipeline = createPickPrecisePass2Pipeline(
    this._device,
    // This pass reuses `fragmentPickMain` with the same pick-gated module as
    // pass 1, so their log frag_depth values match for the equal-test winner
    // selection.
    this._getOrCreateShaderModule(md, this._pickLogDepthEnabled),
    this._getOrCreatePipelineLayout(md),
    // The authoritative pick target format.
    this._pickFormat,
    this._depthFormat,
    doubleSided,
    (md & ShaderDefine.MODEL_HAS_TEXCOORD_1) !== 0,
    (md & ShaderDefine.MODEL_HAS_FEATURE_ID_0) !== 0,
    this._metadataSlotMode(md),
    topology,
    this._pickLogDepthEnabled,
  );
  this._pickPrecisePass2Pipelines.set(key, pipeline);
  return pipeline;
}

/**
 * Gets or creates a velocity pipeline for the given material configuration.
 * It shares the vertex stage and pipeline layout of the colour pipeline; the
 * fragment entry is `fragmentVelocityMain` and the target format is
 * `rg16float`, the scene-framebuffer velocity texture format. Depth is
 * read-only, since the colour pass already wrote depth and the velocity pass
 * shares the same depth view at `depthLoadOp: load`.
 *
 * @param {number} alphaMode - 0=OPAQUE, 1=MASK, 2=BLEND
 * @param {boolean} doubleSided
 * @param {number} [materialDefines=0] See
 *   {@link WebGPUModelPipelineCache#getPipeline}.
 * @returns {GPURenderPipeline}
 */
export function getVelocityVariantPipeline(
  this: WebGPUModelPipelineCache,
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
  let pipeline = this._velocityPipelines.get(key);
  if (pipeline) {
    return pipeline;
  }
  // TODO: extend the error-pipeline fallback to the pick, velocity and
  // classification variants.
  // The velocity pass targets `rg16float`, not the scene-FB G-buffer, so the
  // flat-magenta error pipeline can't be a drop-in fallback here.
  pipeline = createVelocityPipeline(
    this._device,
    this._getOrCreateShaderModule(md),
    this._getOrCreatePipelineLayout(md),
    this._depthFormat,
    alphaMode,
    doubleSided,
    (md & ShaderDefine.MODEL_HAS_TEXCOORD_1) !== 0,
    (md & ShaderDefine.MODEL_HAS_FEATURE_ID_0) !== 0,
    this._sampleCount,
    this._metadataSlotMode(md),
    topology,
  );
  this._velocityPipelines.set(key, pipeline);
  return pipeline;
}

/**
 * Gets or creates a classification pipeline for the given material
 * configuration. It shares the vertex stage and pipeline layout of the lit
 * colour pipeline; the fragment entry is `fragmentClassificationMain`, which
 * samples the globe-depth texture — already bound on the effects bind group
 * at `@group(3) @binding(15)` — and emits `material.baseColorFactor` only
 * where a classifiable surface exists.
 *
 * `WebGPUModelRenderer` uses it when `model.classificationType !== undefined`,
 * routing it in place of the standard colour command at
 * `Pass.TERRAIN_CLASSIFICATION` or `Pass.CESIUM_3D_TILE_CLASSIFICATION`
 * according to the model's classification type.
 *
 * @param {number} alphaMode - 0=OPAQUE, 1=MASK, 2=BLEND
 * @param {boolean} doubleSided
 * @param {number} [materialDefines=0] See
 *   {@link WebGPUModelPipelineCache#getPipeline}.
 * @returns {GPURenderPipeline}
 */
export function getClassificationVariantPipeline(
  this: WebGPUModelPipelineCache,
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
  let pipeline = this._classificationPipelines.get(key);
  if (pipeline) {
    return pipeline;
  }
  // TODO: extend the error-pipeline fallback to the pick, velocity and
  // classification variants.
  // The classification pass has its own target/blend/stencil state, so the
  // scene-FB flat-magenta error pipeline can't be a drop-in fallback here.
  pipeline = createClassificationPipeline(
    this._device,
    this._getOrCreateShaderModule(md),
    this._getOrCreatePipelineLayout(md),
    this._presentationFormat,
    this._depthFormat,
    alphaMode,
    doubleSided,
    (md & ShaderDefine.MODEL_HAS_TEXCOORD_1) !== 0,
    (md & ShaderDefine.MODEL_HAS_FEATURE_ID_0) !== 0,
    this._sampleCount,
    this._metadataSlotMode(md),
    topology,
  );
  this._classificationPipelines.set(key, pipeline);
  return pipeline;
}

/**
 * Gets or creates the model capture pipeline for the
 * dynamic-environment-map scene-capture pass. It renders the model's lit
 * `fragmentMain` into a single cube-face colour attachment of `faceFormat`,
 * against a transient no-stencil `depth24plus` depth target, with no MSAA.
 * The `CAPTURE_MODE` shader define drops the G-buffer slot-1 output so the
 * fragment stage matches that single target.
 *
 * It routes through the separate `_capturePipelines` cache, so it never
 * collides with the on-screen colour pipelines and a capture build never
 * invalidates them. The key includes `faceFormat`, giving an HDR env cube its
 * own variant, plus the same `(alphaMode, doubleSided, materialDefines)`
 * identity as the colour pipeline, so the capture command pairs with the same
 * per-variant pipeline layout and merged bind groups at draw time.
 *
 * It is built synchronously on first miss: the capture pass is debounced and
 * the sky fill rewrites the cube each refresh, so an async-pending frame would
 * read back as a flat sky-only reflection. It shares the device's WGSL module
 * cache, so a face format change only re-runs the cheap pipeline create rather
 * than the WGSL compile.
 *
 * @param {number} alphaMode 0=OPAQUE, 1=MASK, 2=BLEND
 * @param {boolean} doubleSided
 * @param {number} materialDefines see {@link WebGPUModelPipelineCache#getPipeline}
 * @param {GPUTextureFormat} faceFormat env-cube face color attachment format
 * @returns {GPURenderPipeline}
 */
export function getCaptureVariantPipeline(
  this: WebGPUModelPipelineCache,
  alphaMode: number,
  doubleSided: boolean,
  materialDefines: number,
  faceFormat: GPUTextureFormat,
) {
  const md = this._normalizeMaterialDefines(materialDefines);
  // The capture module forks on LOG_DEPTH downstream in
  // `_getOrCreateShaderModule`, from the live `_logDepthEnabled`, but
  // `maybeUpdateForLogDepth` deliberately leaves `_capturePipelines` alone so
  // on-screen format churn can't invalidate capture. Following the globe
  // capture key in `WebGPUGlobeSurfacePipelines.selectCapturePipeline`, the
  // effective log-depth bit folds into the key here, so a runtime log-depth
  // toggle rebuilds the capture pipeline instead of serving a variant with a
  // stale depth encoding, which would break model-to-globe occlusion in the
  // shared face depth buffer.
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
  // CAPTURE_MODE folds into the module fetch, selecting the single-target
  // `FragOutput` variant that drops `@location(1) normalRoughness`. The module
  // cache dedupes across all models on the device.
  const captureModule = this._getOrCreateShaderModule(
    (md | ShaderDefine.CAPTURE_MODE) >>> 0,
  );
  pipeline = createCapturePipeline(
    this._device,
    captureModule,
    this._getOrCreatePipelineLayout(md),
    faceFormat,
    doubleSided,
    (md & ShaderDefine.MODEL_HAS_TEXCOORD_1) !== 0,
    (md & ShaderDefine.MODEL_HAS_FEATURE_ID_0) !== 0,
    this._metadataSlotMode(md),
    topology,
  );
  this._capturePipelines.set(key, pipeline);
  return pipeline;
}
