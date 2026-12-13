/// <reference types="@webgpu/types" />
import { defined, Matrix4, oneTimeWarning } from "@cesium/core";
import { AlphaModes } from "../../Scene/Model/ModelMaterialInfo.js";
import { generateMetadataPickWGSL } from "../../Scene/Model/MetadataWGSLPipelineStage.js";
import Pass from "../Pass.js";
import WebGPUDrawCommand from "./WebGPUDrawCommand.js";
import {
  recordModelPickCommandEmitted,
  recordModelPickReadyGateSkip,
} from "./WebGPUModelPipelineCache.js";
import { ShaderDefine } from "./WebGPUShaderDefines.js";
import {
  attachPickMetadataToColorCommand,
  attachPickToColorCommand,
  attachPickVariantsToColorCommand,
  attachSnapToColorCommand,
} from "./WebGPUPickCommandHelpers.js";
import {
  acquireModelCameraBinding,
  overrideProject2DNormalMatrix,
  packCameraUniforms,
  prepareModelViewLightSlice,
} from "./WebGPUModelCameraAndCapturePack.js";
import {
  getModelShadowCastLayout,
  updateModelShadowCastUniform,
} from "./WebGPUModelShadowAndCaptureHelpers.js";
import { getEffectiveDrawIndexArgs } from "./WebGPUModelWireframeHelpers.js";
import {
  CAMERA_UNIFORM_SIZE,
  type ModelDrawCommand,
  type ModelFrameSetupState,
  type ModelNodeIterationState,
  type ModelPrimitiveColorResult,
  type ModelPrimitivePrepState,
} from "./WebGPUModelTypes.js";

export function emitWebGPUModelPrimitiveColorAndPick(
  frame: ModelFrameSetupState,
  node: ModelNodeIterationState,
  prim: ModelPrimitivePrepState,
): ModelPrimitiveColorResult | null {
  const {
    model,
    frameState,
    preparationWork,
    device,
    cache,
    pipelineCache,
    captureRecords,
    isClassifier,
    colorShadowFlags,
    nonColorShadowFlags,
    shadowCastingActive,
    shadowCameraPositionWC,
    modelHasSilhouette,
    silhouetteStencilRef,
    projectTo2DActive,
    modelMatrix,
    commandBoundingVolume,
  } = frame;
  const {
    nodeIdx,
    runtimeNode,
    transformIsIdentity,
    nodeModelMatrix,
    instanceCount,
    prevNodeModelMatrixForPack,
  } = node;
  const {
    glTFPrimitive,
    matInfo,
    primCache,
    effectiveCullDisabled,
    frontFace,
    primHasSkinning,
    pickDemand,
    pickColor,
    featureIdEntries,
    vertexBuffers,
    suppressSurfaceForEdgesOnly,
    drawPasses,
    modelRenderState,
    mergedMaterialBG,
    mergedInstanceBG,
  } = prim;

  let rootCameraPreparedThisFrame = frame.rootCameraPreparedThisFrame;
  let rootCameraBinding = frame.rootCameraBinding;
  let modelLightSlice = frame.modelLightSlice;
  let rootShadowCastUniformReady = frame.rootShadowCastUniformReady;
  let rootShadowCastModelUB = frame.rootShadowCastModelUB;
  let nodeCameraBG = node.nodeCameraBG;
  let nodeCameraOffsets = node.nodeCameraOffsets;
  let nodeShadowCastUniformReady = node.nodeShadowCastUniformReady;
  let nodeShadowCastModelUB = node.nodeShadowCastModelUB;

  try {
    pipelineCache.setModelDefinesExt2?.(primCache._modelDefinesExt2 ?? 0);
    pipelineCache.setPrimitiveTopology(
      primCache._wireframeActive ? "line-list" : primCache.topology,
      primCache._wireframeActive ? undefined : primCache.stripIndexFormat,
    );
    const drawIndices = getEffectiveDrawIndexArgs(primCache);
    for (let _step = 0; _step < 1; _step++) {
      const activePipeline = isClassifier
        ? pipelineCache.getClassificationPipeline(
            matInfo.alphaMode,
            effectiveCullDisabled,
            // Preserve the materialDefines variant for the
            // classification pipeline so it pairs with the matching
            // per-variant materialBGL the bind group above was
            // constructed against.
            primCache.materialDefines | 0,
            frontFace,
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
            effectiveCullDisabled,
            primCache.materialDefines | 0,
            frontFace,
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
          indexBuffer: drawIndices.indexBuffer,
          indexCount: drawIndices.indexCount,
          indexFormat: drawIndices.indexFormat,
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
              effectiveCullDisabled,
              primCache.materialDefines | 0,
              frontFace,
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
              effectiveCullDisabled,
              primCache.materialDefines | 0,
              frontFace,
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
                effectiveCullDisabled,
                primCache.materialDefines | 0,
                frontFace,
              );
          }
          if (
            matInfo.alphaMode === AlphaModes.BLEND &&
            !defined(primCache.pickPrecisePass2Pipeline)
          ) {
            primCache.pickPrecisePass2Pipeline =
              pipelineCache.getPickPrecisePass2Pipeline(
                matInfo.alphaMode,
                effectiveCullDisabled,
                primCache.materialDefines | 0,
                frontFace,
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
                effectiveCullDisabled,
                primCache.materialDefines | 0,
                frontFace,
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
      const primaryPass = drawPasses[0];
      const activeRenderState = modelHasSilhouette
        ? {
            ...(modelRenderState ?? {}),
            stencilTest: {
              reference:
                primaryPass === Pass.CESIUM_3D_TILE
                  ? (silhouetteStencilRef & 0x7f) | 0x80
                  : silhouetteStencilRef,
            },
          }
        : !isClassifier && primaryPass === Pass.CESIUM_3D_TILE
          ? {
              ...(modelRenderState ?? {}),
              stencilTest: { reference: 0x80 },
            }
          : modelRenderState;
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
        indexBuffer: drawIndices.indexBuffer,
        indexCount: drawIndices.indexCount,
        indexFormat: drawIndices.indexFormat,
        vertexCount: primCache.vertexCount || 0,
        instanceCount: instanceCount,
        pass: primaryPass,
        owner: model,
        boundingVolume: commandBoundingVolume,
        modelMatrix: modelMatrix,
        cull: model._cull ?? true,
        renderState: activeRenderState,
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
          effectiveCullDisabled,
          primCache.materialDefines | 0,
          frontFace,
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
          webgpuCmd._shadowCastCullMode = effectiveCullDisabled
            ? "none"
            : frontFace === "cw"
              ? "front"
              : "back";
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
            effectiveCullDisabled,
            // The pick pipeline must use the same per-variant pipeline
            // layout as the color pipeline so it pairs with the same
            // merged group-1 bind group at draw time.
            primCache.materialDefines | 0,
            frontFace,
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
          indexBuffer: drawIndices.indexBuffer,
          indexCount: drawIndices.indexCount,
          indexFormat: drawIndices.indexFormat,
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
              effectiveCullDisabled,
              primCache.materialDefines | 0,
              frontFace,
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
              effectiveCullDisabled,
              primCache.materialDefines | 0,
              frontFace,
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
                effectiveCullDisabled,
                primCache.materialDefines | 0,
                frontFace,
              );
          }
          if (
            matInfo.alphaMode === AlphaModes.BLEND &&
            !defined(primCache.pickPrecisePass2Pipeline)
          ) {
            primCache.pickPrecisePass2Pipeline =
              pipelineCache.getPickPrecisePass2Pipeline(
                matInfo.alphaMode,
                effectiveCullDisabled,
                primCache.materialDefines | 0,
                frontFace,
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
            effectiveCullDisabled,
            primCache.materialDefines | 0,
            frontFace,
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
            indexBuffer: drawIndices.indexBuffer,
            indexCount: drawIndices.indexCount,
            indexFormat: drawIndices.indexFormat,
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

      return {
        primaryPass,
        webgpuCmdArgs,
        webgpuCmd,
      };
    }
    return null;
  } finally {
    frame.rootCameraPreparedThisFrame = rootCameraPreparedThisFrame;
    frame.rootCameraBinding = rootCameraBinding;
    frame.modelLightSlice = modelLightSlice;
    frame.rootShadowCastUniformReady = rootShadowCastUniformReady;
    frame.rootShadowCastModelUB = rootShadowCastModelUB;
    node.nodeCameraBG = nodeCameraBG;
    node.nodeCameraOffsets = nodeCameraOffsets;
    node.nodeShadowCastUniformReady = nodeShadowCastUniformReady;
    node.nodeShadowCastModelUB = nodeShadowCastModelUB;
  }
}
