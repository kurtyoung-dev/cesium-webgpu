/// <reference types="@webgpu/types" />
import { defined, Matrix4 } from "@cesium/core";
import {
  createMaterialInfoView,
  getOrCreateMaterialInfo,
  AlphaModes,
} from "../../Scene/Model/ModelMaterialInfo.js";
import { scheduleModelPhotogrammetryDelighting } from "../../Scene/Model/TilesetPhotogrammetryDelighter.js";
import { extractPrimitiveGeometry } from "../../Scene/Model/ModelPrimitiveGeometry.js";
import { projectPositionsTo2D } from "../../Scene/Model/SceneMode2DPipelineStage.js";
import { ensureMorphTargetResources } from "./WebGPUModelMorphTargets.js";
import { maybeRunModelPrimitiveComputeDeform } from "./WebGPUModelDeformDispatcher.js";
import {
  ensureFeatureIdResources,
  encodeFeatureIdCompatibilityToken,
  getSelectedImplicitFeatureId,
  synthesizeImplicitFeatureIdData,
} from "./WebGPUModelFeatureId.js";
import { resolveWebGPUModelMetadata } from "./WebGPUModelMetadataCache.js";
import Pass from "../Pass.js";
import EdgeDisplayMode from "../../Scene/EdgeDisplayMode.js";
import WebGPUBuffer from "./WebGPUBuffer.js";
import { ShaderDefine } from "./WebGPUShaderDefines.js";
import { ensurePickId } from "./WebGPUPickCommandHelpers.js";
import { resolveAndSyncPrimCullState } from "./WebGPUModelNodeSetup.js";
import {
  applyCustomShaderTranslucency,
  applyPrimitiveMetadataToPipelineCache,
  createVertexBuffer,
  getCustomShaderEntries,
  getGeometryAnnotationMask,
  getPrimitiveGeometryView,
  hasMaterialGenerationChanged,
  resolveCustomShaderAlphaMode,
} from "./WebGPUModelBuffersAndCustomShaders.js";
import { destroyPrimitiveCacheResources } from "./WebGPUModelCacheCleanup.js";
import {
  getOrCreateMergedInstanceBindGroup,
  getOrCreateMergedMaterialBindGroup,
  getOrCreateModelIBLEntries,
} from "./WebGPUModelIBLAndInstanceBindGroups.js";
import { resolveModelExt2AndImageryBindings } from "./WebGPUModelImageryDraping.js";
import { syncPrimitiveWireframeState } from "./WebGPUModelWireframeHelpers.js";
import {
  createPackedMaterialUploadState,
  packActiveWgslTileStyleUniforms,
  packMaterialUniforms,
  uploadPackedMaterialUniformsIfChanged,
} from "./WebGPUModelMaterialAndLightPack.js";
import { refreshDeferredModelTextures } from "./WebGPUModelMaterialTextures.js";
import {
  ensurePrimitiveCache,
  getModelTextureEntries,
} from "./WebGPUModelPrimitiveCacheBuilder.js";
import {
  FLAG_HAS_INSTANCING,
  MATERIAL_UNIFORM_SIZE,
  MERGED_MATERIAL_SLOT_PRIMARY,
  type FeatureIdResourcesLike,
  type MaterialInfo,
  type ModelFrameSetupState,
  type ModelMetadataDescriptor,
  type ModelNodeIterationState,
  type ModelPrimitivePrepState,
  type MorphTargetResourcesLike,
  type PrimitiveGeometry,
} from "./WebGPUModelTypes.js";

export function prepareWebGPUModelPrimitive(
  frame: ModelFrameSetupState,
  node: ModelNodeIterationState,
  primIdx: number,
): ModelPrimitivePrepState | null {
  const {
    model,
    frameState,
    pipelineWarmupOnly,
    context,
    resetTemporalHistory,
    preparationWork,
    device,
    cache,
    enqueueMip,
    pipelineCache,
    isClassifier,
    modelSplitDirection,
    modelSplitPositionPx,
    modelColor,
    modelHasColor,
    modelColorBlend,
    modelHasSilhouette,
    modelMatrix,
  } = frame;
  const {
    nodeIdx,
    runtimeNode,
    prims,
    nodeModelMatrix,
    isNegativeScale,
    frontFace,
    project2DActive,
    project2DNodeWorld,
    hasSkinning,
    nodeJointBuffer,
    nodePrevJointBuffer,
    hasInstancing,
    instanceBuffer,
    instanceCount,
    prevNodeModelMatrixForPack,
  } = node;

  for (let _step = 0; _step < 1; _step++) {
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
        model as unknown as Parameters<typeof getSelectedImplicitFeatureId>[0],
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
        geometry.metadataMatTransport = metadataDescriptor.metadataMatTransport;
        geometry.wgslStyleSchemaKey = metadataDescriptor.wgslStyleSchemaKey;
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

    // Apply metadata, vector/outline/imagery bindings, and debugWireframe topology.
    applyPrimitiveMetadataToPipelineCache(pipelineCache, primCache);
    // prettier-ignore
    const vecOut = resolveModelExt2AndImageryBindings(device, pipelineCache, model, cache, primCache, geometry, modelSplitPositionPx);
    syncPrimitiveWireframeState(
      device,
      pipelineCache,
      model,
      primCache,
      geometry,
    );

    // Re-fetch primary color/depth pipelines when format, error swap, ext2, or
    // wireframe topology transitions invalidated the cached pipeline handle.
    const effectiveCullDisabled = resolveAndSyncPrimCullState(
      model,
      matInfo,
      isNegativeScale,
      primCache,
    );

    const stamp3DTileStencil =
      !isClassifier &&
      matInfo.alphaMode !== AlphaModes.BLEND &&
      model.opaquePass === Pass.CESIUM_3D_TILE;
    const errorSwapped =
      primCache._fetchedErrorGen !== pipelineCache._errorSwapGeneration;
    if (
      primCache._pipelineNeedsRefetch ||
      primCache.pipeline === null ||
      primCache._stamp3DTileStencil !== stamp3DTileStencil ||
      errorSwapped
    ) {
      // Preserve the materialDefines variant across the format-change
      // refetch.
      const md = primCache.materialDefines | 0;
      primCache.pipeline = pipelineCache.getPipeline(
        matInfo.alphaMode,
        effectiveCullDisabled,
        md,
        frontFace,
        stamp3DTileStencil,
      );
      if (matInfo.alphaMode === AlphaModes.BLEND) {
        primCache.depthWritePipeline = pipelineCache.getDepthWritePipeline(
          matInfo.alphaMode,
          effectiveCullDisabled,
          md,
          frontFace,
        );
      }
      primCache._stamp3DTileStencil = stamp3DTileStencil;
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
    const rawPrimHasSkinning = hasSkinning && primCache.hasSkinningAttributes;

    // Morph targets: create/update GPU resources per-primitive
    const morphWeights = runtimeNode.morphWeights ?? runtimeNode._morphWeights;
    const rawPrimHasMorphTargets =
      geometry.morphTargetCount > 0 &&
      defined(morphWeights) &&
      morphWeights.length > 0;
    const computeDeformActive = maybeRunModelPrimitiveComputeDeform({
      device,
      context,
      model,
      cache,
      primCache,
      nodeIdx,
      geometry: geometry as unknown as Parameters<
        typeof maybeRunModelPrimitiveComputeDeform
      >[0]["geometry"],
      primHasMorphTargets: rawPrimHasMorphTargets,
      primHasSkinning: rawPrimHasSkinning,
      morphWeights: morphWeights ?? null,
      resetTemporalHistory,
      pipelineWarmupOnly,
    });
    const primHasSkinning = !computeDeformActive && rawPrimHasSkinning;
    const primHasMorphTargets = !computeDeformActive && rawPrimHasMorphTargets;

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
    primCache._wgslStyleSchemaKey = geometry.wgslStyleSchemaKey ?? null;
    packActiveWgslTileStyleUniforms(
      model,
      primCache.materialData,
      primCache._wgslStyleSchemaKey,
    );
    const deformHandle =
      computeDeformActive && !project2DActive ? primCache.deformHandle : null;
    if (deformHandle) {
      primCache.materialData[179] = 1.0;
    }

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
      const pmModel = model as unknown as {
        delightPhotogrammetry?: boolean;
        wallSunRelight?: boolean;
        nightCityEmission?: boolean;
      };
      if (pmModel.delightPhotogrammetry === true) {
        currentFlags |= 67108864;
        scheduleModelPhotogrammetryDelighting(model);
      }
      if (
        pmModel.wallSunRelight === true ||
        pmModel.delightPhotogrammetry === true
      ) {
        currentFlags |= 134217728;
      }
      if (pmModel.nightCityEmission === true) {
        currentFlags |= 268435456;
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
    const positionBuffer0 = deformHandle
      ? deformHandle.positionBuffer
      : project2DActive && defined(primCache.positionBuffer2D)
        ? primCache.positionBuffer2D
        : primCache.positionBuffer;
    const normalBuffer1 =
      deformHandle && primCache.normalBuffer
        ? deformHandle.normalBuffer
        : primCache.normalBuffer || pipelineCache.defaultNormalBuffer;
    const tangentBuffer2 =
      deformHandle && primCache.tangentBuffer
        ? deformHandle.tangentBuffer
        : primCache.tangentBuffer || pipelineCache.defaultTangentBuffer;
    const vertexBuffers = [
      positionBuffer0,
      normalBuffer1,
      tangentBuffer2,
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
      if (classType === 1 /* CESIUM_3D_TILE */ || classType === 2 /* BOTH */) {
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
      deformHandle ? deformHandle.deformedBuffer : morphDeltaBuffer,
      morphWeightBuffer,
      instanceBuffer,
      nodePrevJointBuffer,
      prevMorphWeightBuffer,
      instanceBuffer,
      vecOut.clippingBuffer,
      vecOut.vectorBuffer,
      vecOut.outlineBuffer,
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
        effectiveCullDisabled,
        primCache.materialDefines | 0,
        model.isInvisible(),
        frontFace,
      );
    }
    return {
      rp,
      primKey,
      geometry,
      glTFPrimitive,
      matInfo,
      primCache,
      effectiveCullDisabled,
      frontFace,
      primHasSkinning,
      primHasMorphTargets,
      pickDemand,
      pickColor,
      motionEnabled,
      passClass,
      featureIdEntries,
      featureIdRes,
      vertexBuffers,
      edgeDisplayMode,
      suppressSurfaceForEdgesOnly,
      drawPasses,
      modelRenderState,
      iblEntries,
      mergedMaterialBG,
      mergedInstanceBG,
    };
  }
  return null;
}
