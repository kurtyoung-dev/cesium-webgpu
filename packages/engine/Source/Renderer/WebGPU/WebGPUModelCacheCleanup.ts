/// <reference types="@webgpu/types" />
import { defined } from "@cesium/core";
import { destroyMorphTargetResources } from "./WebGPUModelMorphTargets.js";
import { destroyInstancingResources } from "./WebGPUModelInstancing.js";
import {
  destroyFeatureIdResources,
  destroyPerFeaturePickResources,
} from "./WebGPUModelFeatureId.js";
import { destroyMetadataResources } from "./WebGPUModelMetadata.js";
import { destroyPickIds } from "./WebGPUPickCommandHelpers.js";
import {
  destroyEdgeEmitterCache,
  destroyEdgePrimitiveResources,
} from "./WebGPUEdgeVisibilityEmitter.js";
import { destroyPrimitiveOutlineResources } from "./WebGPUModelVectorAndOutlineHelpers.js";
import { destroyPrimitiveWireframeResources } from "./WebGPUModelWireframeHelpers.js";
import { destroyModelImageryDraping } from "./WebGPUModelImageryDraping.js";
import { destroyWebGPUModelPointCloudResources } from "./WebGPUModelPointCloudBridge.js";
import type {
  CancelMipFn,
  ModelLike,
  ModelWebGPUCache,
  PrimitiveRenderData,
} from "./WebGPUModelTypes.js";

/**
 * Destroys cached WebGPU resources for a Model.
 */
/**
 * Destroys one primitive cache slot's GPU resources (vertex/index/material
 * buffers, created textures, morph/featureId/metadata/edge resources).
 * Shared by full-model teardown ({@link destroyWebGPUModelResources}) and the
 * late-metadata rebuild path, where a primitive whose structural-metadata
 * resolution materializes after its cache froze a metadata-less pipeline
 * variant is destroyed and rebuilt in place.
 *
 * @param {object|undefined} pc per-primitive cache slot
 * @private
 */
export function destroyPrimitiveCacheResources(
  pc: PrimitiveRenderData | undefined,
  cancelMip?: CancelMipFn,
) {
  if (!defined(pc)) {
    return;
  }

  let firstDestroyError: unknown;
  let hasDestroyError = false;
  const destroyBestEffort = (destroy: () => void): void => {
    try {
      destroy();
    } catch (error) {
      if (!hasDestroyError) {
        firstDestroyError = error;
        hasDestroyError = true;
      }
    }
  };

  // Bind groups do not have an explicit destroy operation. Release the cache
  // record before destroying any of the buffers it references.
  pc._mergedInstanceBindGroupCache = undefined;
  // Release the merged group-1 records too: a late-metadata rebuild destroys
  // and recreates the material buffers, so the cached bind groups must drop
  // their now-dangling buffer references.
  pc._mergedMaterialBindGroupCache = undefined;
  pc._mergedMaterialBindGroupCacheSilhouette = undefined;
  pc._mergedMaterialBindGroupCacheTranslucent = undefined;
  pc.materialBindGroup = null;
  pc.textureBindGroup = null;
  pc.textureViews = null;
  pc.textureSamplers = null;
  pc.resolveTextureSampler = null;
  pc.textureEntries = null;

  const buffers = [
    pc.positionBuffer,
    pc.positionBuffer2D,
    pc.normalBuffer,
    pc.tangentBuffer,
    pc.uvBuffer,
    pc.uv1Buffer,
    pc.colorBuffer,
    pc.jointsBuffer,
    pc.weightsBuffer,
    pc.featureIdBuffer,
    pc.indexBuffer,
    pc.materialBuffer,
    // Translucent-class alternate material UB.
    pc.materialBufferTranslucent,
    // Silhouette-pass alternate material UB.
    pc.materialBufferSilhouette,
  ];
  pc.positionBuffer = null;
  pc.positionBuffer2D = null;
  pc.normalBuffer = null;
  pc.tangentBuffer = null;
  pc.uvBuffer = null;
  pc.uv1Buffer = null;
  pc.colorBuffer = null;
  pc.jointsBuffer = null;
  pc.weightsBuffer = null;
  pc.featureIdBuffer = null;
  pc.indexBuffer = null;
  pc.materialBuffer = null;
  pc.materialBufferTranslucent = null;
  pc.materialBufferSilhouette = null;
  for (let i = 0; i < buffers.length; i++) {
    const buffer = buffers[i];
    if (defined(buffer)) {
      destroyBestEffort(() => buffer.destroy());
    }
  }
  // There is no per-primitive light UB to destroy: the light block rides the
  // context-owned per-frame ring, which no model owns or frees.

  // Destroy created GPU textures (not default ones)
  const gpuTextures = pc.gpuTextures;
  pc.gpuTextures = [];
  for (const tex of gpuTextures) {
    if (defined(tex)) {
      if (defined(cancelMip)) {
        destroyBestEffort(() => cancelMip(tex));
      }
      destroyBestEffort(() => tex.destroy());
    }
  }

  // Destroy morph target resources
  destroyBestEffort(() => destroyMorphTargetResources(pc));

  // Destroy feature ID resources
  destroyBestEffort(() => destroyFeatureIdResources(pc));

  // Destroy metadata GPU resources (the slot-9 vertex buffer).
  destroyBestEffort(() => destroyMetadataResources(pc));

  // Destroy per-primitive edge buffers. `edgeResources === false` is
  // the sentinel for "primitive had no edges"; skip in that case.
  const edgeResources = pc.edgeResources;
  pc.edgeResources = null;
  if (edgeResources && (edgeResources as unknown) !== false) {
    destroyBestEffort(() => destroyEdgePrimitiveResources(edgeResources));
  }
  destroyBestEffort(() => destroyPrimitiveOutlineResources(pc));
  destroyBestEffort(() => destroyPrimitiveWireframeResources(pc));

  const deformHandle = pc.deformHandle;
  pc.deformHandle = null;
  if (defined(deformHandle)) {
    destroyBestEffort(() => deformHandle.destroy());
  }

  if (hasDestroyError) {
    throw firstDestroyError;
  }
}

/**
 * Reentrancy-safe common disposer for explicit Model teardown, ownership-tuple
 * mismatch, and device-invalidation callbacks.
 *
 * `model._webgpuCache` may already be undefined when the scene-level recovery
 * walk ran first. The captured cache is still safe to drain; only a different
 * live cache blocks disposal so an old callback cannot tear down a replacement.
 */
export function disposeWebGPUModelCache(
  model: ModelLike,
  cache: ModelWebGPUCache,
): void {
  const activeCache = model._webgpuCache;
  if (
    cache._disposeInProgress === true ||
    (defined(activeCache) && activeCache !== cache)
  ) {
    return;
  }
  cache._disposeInProgress = true;
  if (activeCache === cache) {
    // Detach first. Any nested destroy path now sees no active cache instead
    // of releasing the shared lease or native buffers a second time.
    model._webgpuCache = undefined;
  }

  const unsubscribe = cache._deviceInvalidationUnsub;
  cache._deviceInvalidationUnsub = null;
  try {
    unsubscribe?.();
  } catch {
    // The context may already have cleared its subscriber bus during full
    // teardown. Native resource disposal remains mandatory in that case.
  }

  let firstDestroyError: unknown;
  let hasDestroyError = false;
  const destroyBestEffort = (destroy: () => void): void => {
    try {
      destroy();
    } catch (error) {
      if (!hasDestroyError) {
        firstDestroyError = error;
        hasDestroyError = true;
      }
    }
  };

  // There are no model-level or 2D/IDL camera GPU buffers to release: their
  // bytes come from the context-owned per-frame arena, which is torn down
  // before that context's ring allocator. Only the CPU staging arrays live on
  // this cache, and those are plain GC.
  const modelShadowCastUB = cache.shadowCastUB;
  cache.shadowCastUB = undefined;
  if (defined(modelShadowCastUB)) {
    destroyBestEffort(() => modelShadowCastUB.destroy());
  }

  // Release every per-primitive pick ID back to the registry so its slot can
  // be reused. This is a no-op if the model never entered a render or pick
  // pass.
  destroyBestEffort(() =>
    destroyPickIds(cache as unknown as Parameters<typeof destroyPickIds>[0]),
  );

  // Every primitive is an independent owner. A lost-device implementation is
  // allowed to throw from destroy(), but that must not strand later owners.
  const primKeys = Object.keys(cache.primitives);
  for (let i = 0; i < primKeys.length; i++) {
    const primitive = cache.primitives[primKeys[i]];
    destroyBestEffort(() =>
      destroyPrimitiveCacheResources(
        primitive,
        cache._cancelTextureMipGeneration,
      ),
    );
  }

  // Per-feature pick IDs and their lookup texture are model-wide owners, not
  // part of the generic per-primitive pick-ID record. Primitive teardown above
  // first drops every alias to the shared texture; now release it exactly once
  // and drain every registry ID even if an earlier one throws.
  destroyBestEffort(() => destroyPerFeaturePickResources(cache));

  // Destroy the shared edge pipeline cache.
  const edgeEmitterCache = cache.edgeEmitterCache;
  cache.edgeEmitterCache = null;
  if (defined(edgeEmitterCache)) {
    destroyBestEffort(() => destroyEdgeEmitterCache(edgeEmitterCache));
  }

  const deformDispatcher = cache.deformDispatcher;
  cache.deformDispatcher = null;
  if (defined(deformDispatcher)) {
    destroyBestEffort(() => deformDispatcher.destroy());
  }

  destroyBestEffort(() => destroyWebGPUModelPointCloudResources(cache));

  // Destroy per-node skinning + instancing resources. Clear each identity
  // before invoking foreign/native destruction so reentrancy cannot see it.
  const nodeKeys = Object.keys(cache.nodes);
  for (let i = 0; i < nodeKeys.length; i++) {
    const nc = cache.nodes[nodeKeys[i]];
    if (!defined(nc)) {
      continue;
    }
    const jointBuffer = nc.jointBuffer;
    nc.jointBuffer = undefined;
    if (defined(jointBuffer)) {
      destroyBestEffort(() => jointBuffer.destroy());
    }
    const prevJointBuffer = nc.prevJointBuffer;
    nc.prevJointBuffer = undefined;
    if (defined(prevJointBuffer)) {
      destroyBestEffort(() => prevJointBuffer.destroy());
    }
    const nodeShadowCastUB = nc.shadowCastUB;
    nc.shadowCastUB = undefined;
    if (defined(nodeShadowCastUB)) {
      destroyBestEffort(() => nodeShadowCastUB.destroy());
    }
    // There are no per-node camera buffers either; see the model-level note
    // above. Nothing per-node to release for the camera block.
    destroyBestEffort(() => destroyInstancingResources(nc));
  }

  const customShaderUB = cache._customShader?.uboBuffer;
  if (defined(cache._customShader)) {
    cache._customShader.uboBuffer = null;
  }
  if (defined(customShaderUB)) {
    destroyBestEffort(() => customShaderUB.destroy());
  }
  destroyBestEffort(() => destroyModelImageryDraping(cache));

  // Pipeline teardown returns the generation-partitioned shared-resource
  // lease. It must run even when any model-owned destroy above failed.
  destroyBestEffort(() => cache.pipelineCache.destroy());

  // Release every model-local identity map/reference even if a lost-device
  // destroy implementation threw.
  cache.primitives = {};
  cache.geometryViews = {};
  cache.nodes = {};
  cache.effectsBG = null;
  cache.edgeEmitterCache = null;
  cache._iblEntriesMemo = undefined;
  cache._customShader = null;
  cache.cameraData = null;
  cache.lightData = null;
  cache.prevModelMatrix = null;
  cache._enqueueTextureMipGeneration = undefined;
  cache._cancelTextureMipGeneration = undefined;

  if (hasDestroyError) {
    throw firstDestroyError;
  }
}

export function destroyWebGPUModelResources(model: ModelLike): void {
  const cache = model._webgpuCache;
  if (defined(cache)) {
    disposeWebGPUModelCache(model, cache);
  }
}
