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
import { defined, Matrix4 } from "@cesium/core";
import {
  warnWebGPUFallbackOnce,
  type FallbackLogContext,
} from "./WebGPUFallbackWarning.js";
import {
  WebGPUModelPreparationDemand,
  classifyWebGPUModelPreparationDemand,
} from "./WebGPUModelPreparationAdmission.js";
import {
  applyCustomShaderTranslucency,
  createGPUTextureFromReader,
  hasMaterialGenerationChanged,
  resolveCustomShaderAlphaMode,
  shouldPrepareModelCustomShaderResources,
} from "./WebGPUModelBuffersAndCustomShaders.js";
import { destroyWebGPUModelResources } from "./WebGPUModelCacheCleanup.js";
import {
  getOrCreateModelCaptureCommands,
  preparePackedJointHistoryForFrame,
  resolvePreviousMatrixForFrame,
} from "./WebGPUModelCameraAndCapturePack.js";
import { setupWebGPUModelFrame } from "./WebGPUModelFrameSetup.js";
import {
  getOrCreateMergedInstanceBindGroup,
  getOrCreateMergedMaterialBindGroup,
  getOrCreateModelIBLEntries,
} from "./WebGPUModelIBLAndInstanceBindGroups.js";
import {
  createPackedMaterialUploadState,
  packLightUniforms,
  packPunctualLights,
  uploadPackedMaterialUniformsIfChanged,
} from "./WebGPUModelMaterialAndLightPack.js";
import {
  createMaterialTextures,
  disposeStaleWebGPUModelCache,
  refreshDeferredModelTextures,
} from "./WebGPUModelMaterialTextures.js";
import {
  finalizeWebGPUModelNode,
  setupWebGPUModelNode,
} from "./WebGPUModelNodeSetup.js";
import { ensurePrimitiveCache } from "./WebGPUModelPrimitiveCacheBuilder.js";
import { emitWebGPUModelPrimitiveColorAndPick } from "./WebGPUModelPrimitiveColorAndPick.js";
import { emitWebGPUModelPrimitiveDerivedAndEdges } from "./WebGPUModelPrimitiveDerivedAndEdges.js";
import { prepareWebGPUModelPrimitive } from "./WebGPUModelPrimitiveResourcePrep.js";
import {
  areModelPointCloudBridgePipelinesReady,
  shouldUseModelPointCloudBridge,
  updateWebGPUModelPointCloudPrimitive,
} from "./WebGPUModelPointCloudBridge.js";
import {
  getCurrentModelLightShadowMap,
  getModelCommandShadowFlags,
  getModelShadowCastLayout,
  getStyledTranslucentModelShadowFlags,
  isModelShadowCastingActive,
  isModelShadowReceivingActive,
  updateModelShadowCastUniform,
} from "./WebGPUModelShadowAndCaptureHelpers.js";
import type { ModelLike, ModelRenderContext } from "./WebGPUModelTypes.js";

/**
 * Updates or creates WebGPU draw commands for a Model.
 * Called from Model.submitDrawCommands() via the feature renderer.
 * Commands are pushed to frameState.commandList.
 *
 * Iterates sceneGraph._runtimeNodes -> runtimeNode.runtimePrimitives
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
        "Model.customShader with GLSL-only text is not supported on the WebGPU " +
        "backend. Supply wgslFragmentShaderText / wgslVertexShaderText for a " +
        "native-WGSL customShader. The GLSL is ignored; the model renders " +
        "with the standard PBR pipeline.",
    );
  }

  const frame = setupWebGPUModelFrame(model, frameState, pipelineWarmupOnly);
  if (frame === null || !Array.isArray(frame?.runtimeNodes)) {
    return;
  }

  const {
    cache,
    commandList,
    commandListStart,
    modelMatrix,
    preparationWork,
    runtimeNodes,
    silhouetteColorCommands,
  } = frame;

  for (let nodeIdx = 0; nodeIdx < runtimeNodes.length; nodeIdx++) {
    const node = setupWebGPUModelNode(frame, nodeIdx);
    if (node === null) {
      continue;
    }

    const { prims } = node;
    for (let primIdx = 0; primIdx < prims.length; primIdx++) {
      const rp = prims[primIdx];
      if (
        shouldUseModelPointCloudBridge(
          frame.model,
          rp?.primitive ?? rp?._primitive,
        ) &&
        updateWebGPUModelPointCloudPrimitive(frame, node, primIdx, rp)
      ) {
        continue;
      }
      const prim = prepareWebGPUModelPrimitive(frame, node, primIdx);
      if (prim === null) {
        continue;
      }
      const colorResult = emitWebGPUModelPrimitiveColorAndPick(
        frame,
        node,
        prim,
      );
      if (colorResult === null) {
        continue;
      }
      emitWebGPUModelPrimitiveDerivedAndEdges(frame, node, prim, colorResult);
    }

    finalizeWebGPUModelNode(frame, node);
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
  const hasBridgeAdapters =
    defined(cache._pointCloudBridgeAdapters) &&
    Object.keys(cache._pointCloudBridgeAdapters).length > 0;
  if (primitiveKeys.length === 0 && !hasBridgeAdapters) {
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
  if (!areModelPointCloudBridgePipelinesReady(cache)) {
    return false;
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
