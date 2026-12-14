/// <reference types="@webgpu/types" />
import { defined, Matrix4 } from "@cesium/core";
import {
  AlphaModes,
  MaterialFlags,
} from "../../Scene/Model/ModelMaterialInfo.js";
import { normalizeColorData } from "../../Scene/Model/ModelPrimitiveGeometry.js";
import StyleCommandsNeeded from "../../Scene/Model/StyleCommandsNeeded.js";
import Pass from "../Pass.js";
import EdgeDisplayMode from "../../Scene/EdgeDisplayMode.js";
import WebGPUBuffer from "./WebGPUBuffer.js";
import WebGPUDrawCommand from "./WebGPUDrawCommand.js";
import type WebGPUModelPipelineCache from "./WebGPUModelPipelineCache.js";
import {
  CAMERA_LOG_FACTOR_FLOAT,
  CAMERA_LOG_NEAR_FLOAT,
  isWebGPULogDepthActive,
  isWebGPUPickLogDepthActive,
  packCameraLogDepthLanes,
} from "./WebGPULogDepth.js";
import { attachSnapToColorCommand } from "./WebGPUPickCommandHelpers.js";
import {
  createEdgeEmitterCache,
  createEdgePrimitiveResources,
  ensureEdgeEmitterPipeline,
  ensureEdgeEmitterSnapPipeline,
  extractEdgeGeometry,
  writeEdgeEmitterUniforms,
  type EdgePrimitiveResources,
} from "./WebGPUEdgeVisibilityEmitter.js";
import { expandColorsToRGBA } from "./WebGPUModelBuffersAndCustomShaders.js";
import { getOrCreateMergedMaterialBindGroup } from "./WebGPUModelIBLAndInstanceBindGroups.js";
import {
  createPackedMaterialUploadState,
  packActiveWgslTileStyleUniforms,
  packMaterialUniforms,
  uploadPackedMaterialUniformsIfChanged,
} from "./WebGPUModelMaterialAndLightPack.js";
import {
  FLAG_HAS_INSTANCING,
  MATERIAL_UNIFORM_SIZE,
  MERGED_MATERIAL_SLOT_SILHOUETTE,
  MERGED_MATERIAL_SLOT_TRANSLUCENT,
  type ModelDrawCommand,
  type ModelFrameSetupState,
  type ModelNodeIterationState,
  type ModelPrimitiveColorResult,
  type ModelPrimitivePrepState,
} from "./WebGPUModelTypes.js";

// Scratch matrices for the edge-emitter MVP/MV build (avoids per-
// primitive allocation inside the hot loop).
const scratchEdgeMVP = new Matrix4();
const scratchEdgeMVPArray = new Float32Array(16);
const scratchEdgeMV = new Matrix4();
const scratchEdgeMVArray = new Float32Array(16);
// Scratch CameraUniforms-shaped lane carrier, so the edge UB's snap
// log-depth pair is derived by `packCameraLogDepthLanes` rather than a
// re-implementation. Sized to reach the highest lane the packer writes
// (CAMERA_LOG_FAR_FLOAT = 59).
const scratchEdgeLogLanes = new Float32Array(60);

export function emitWebGPUModelPrimitiveDerivedAndEdges(
  frame: ModelFrameSetupState,
  node: ModelNodeIterationState,
  prim: ModelPrimitivePrepState,
  colorResult: ModelPrimitiveColorResult,
): void {
  const {
    model,
    frameState,
    context,
    preparationWork,
    commandList,
    device,
    cache,
    pipelineCache,
    isClassifier,
    nonColorShadowFlags,
    styledTranslucentShadowFlags,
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
    modelMatrix,
    commandBoundingVolume,
    idlDuplicateActive,
  } = frame;
  const {
    nodeModelMatrix,
    hasInstancing,
    instanceCount,
    prevNodeModelMatrixForPack,
    nodeIdlCameraBG,
    nodeIdlCameraOffsets,
    nodeIdlModelMatrix2D,
    nodeIdlBoundingSphere2D,
    nodeCameraBG,
  } = node;
  const {
    rp,
    geometry,
    matInfo,
    primCache,
    effectiveCullDisabled,
    frontFace,
    primHasSkinning,
    primHasMorphTargets,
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
  } = prim;
  const { primaryPass, webgpuCmdArgs, webgpuCmd } = colorResult;

  for (let _step = 0; _step < 1; _step++) {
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
          effectiveCullDisabled,
          // The velocity pipeline must use the same per-variant
          // pipeline layout as the color pipeline so it pairs with the
          // same merged group-1 bind group at draw time.
          primCache.materialDefines | 0,
          frontFace,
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
    // A transmissive surface samples the scene behind it. The frustum loop
    // draws a Pass.OPAQUE command that sets this after a capture of that
    // scene; other passes keep their own order.
    if (matInfo.hasTransmission === true && !isClassifier) {
      webgpuCmdArgs.isTransmissive = true;
      webgpuCmd.isTransmissive = true;
    }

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
      const silhouetteCmd = new WebGPUDrawCommand({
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
      primCache.materialData[178] > 1.5 ||
      !defined(scn) ||
      scn !== StyleCommandsNeeded.ALL_OPAQUE;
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
        primCache.materialBufferTranslucent = WebGPUBuffer.createUniformBuffer(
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
      packActiveWgslTileStyleUniforms(
        model,
        primCache.materialDataTranslucent,
        primCache._wgslStyleSchemaKey,
      );
      primCache.materialDataTranslucent[179] = primCache.materialData[179];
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
          true,
          // The translucent dual-command pipeline shares the same
          // per-variant materialBGL as the primary so the
          // mergedMaterialBGTranslucent below validates against it.
          primCache.materialDefines | 0,
          frontFace,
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
        const twinOIT = (
          pipelineCache as Pick<WebGPUModelPipelineCache, "getOITColorConfig">
        ).getOITColorConfig(
          AlphaModes.BLEND,
          true,
          primCache.materialDefines | 0,
          frontFace,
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
      // The scene-framebuffer edge pipeline writes logarithmic depth only for
      // a context created with `modelEdgeLogDepth`.
      const sceneLogDepthActive =
        (context as unknown as { _options?: { modelEdgeLogDepth?: boolean } })
          ._options?.modelEdgeLogDepth === true &&
        isWebGPULogDepthActive(
          context as unknown as Parameters<typeof isWebGPULogDepthActive>[0],
          frameState,
        );
      ensureEdgeEmitterPipeline(
        cache.edgeEmitterCache,
        device,
        sceneColorFormat,
        sceneSampleCount,
        sceneLogDepthActive,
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
        const explicitEdgeColor = (
          model as {
            _edgeColor?: {
              red?: number;
              green?: number;
              blue?: number;
              alpha?: number;
            };
          }
        )._edgeColor;
        const mc = explicitEdgeColor ?? model.color;
        const edgeColor = {
          r: mc?.red ?? 1.0,
          g: mc?.green ?? 1.0,
          b: mc?.blue ?? 1.0,
          a: defined(explicitEdgeColor)
            ? -(explicitEdgeColor?.alpha ?? 1.0) - 1.0
            : (mc?.alpha ?? 1.0),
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
          if (defined(frameState)) {
            (
              frameState as { edgeVisibilityRequested?: boolean }
            ).edgeVisibilityRequested = true;
          }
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
}
