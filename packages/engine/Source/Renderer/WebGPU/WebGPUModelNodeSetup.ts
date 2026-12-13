/// <reference types="@webgpu/types" />
import { BoundingSphere, defined, Matrix3, Matrix4 } from "@cesium/core";
import { AlphaModes } from "../../Scene/Model/ModelMaterialInfo.js";
import Pass from "../Pass.js";
import { extractSkinData } from "../../Scene/Model/ModelSkinData.js";
import { ensureInstancingResources } from "./WebGPUModelInstancing.js";
import type WebGPUBuffer from "./WebGPUBuffer.js";
import {
  ensureJointMatricesBuffer,
  ensurePrevJointMatricesBuffer,
} from "./WebGPUModelBuffersAndCustomShaders.js";
import {
  acquireModelCameraBinding,
  isIdentityMatrix4,
  packCameraUniforms,
  prepareModelViewLightSlice,
  preparePackedJointHistoryForFrame,
  resolvePreviousMatrixForFrame,
  scratchIdl2DModelMatrix,
  scratchNodeModelMatrix,
  scratchPrevIdl2DModelMatrix,
  scratchProject2DNodeWorld,
} from "./WebGPUModelCameraAndCapturePack.js";
import {
  CAMERA_UNIFORM_SIZE,
  type InstancingResourcesLike,
  type ModelFrameSetupState,
  type ModelNodeIterationState,
} from "./WebGPUModelTypes.js";

const scratchCullUpperLeft = new Matrix3();

/** Computes effective backface cull flag and invalidates cached pipelines on cull/winding flips. */
export function resolveAndSyncPrimCullState(
  model: { backFaceCulling?: boolean; opaquePass?: number },
  matInfo: { isDoubleSided: boolean; alphaMode: number },
  isNegativeScale: boolean,
  primCache: import("./WebGPUModelTypes.js").PrimitiveRenderData,
): boolean {
  const effectiveCullDisabled =
    model.backFaceCulling === false ||
    matInfo.isDoubleSided ||
    matInfo.alphaMode === AlphaModes.BLEND ||
    model.opaquePass === Pass.TRANSLUCENT;
  const cullStateKey = `${effectiveCullDisabled ? 1 : 0}|${isNegativeScale ? 1 : 0}`;
  if (primCache._cullStateKey !== cullStateKey) {
    primCache._cullStateKey = cullStateKey;
    primCache.pipeline = null;
    primCache.depthWritePipeline = null;
    primCache.silhouettePipeline = null;
    primCache.pickPipeline = null;
    primCache.snapPipeline = null;
    primCache.pickHoverPipeline = null;
    primCache.pickPrecisePass1Pipeline = null;
    primCache.pickPrecisePass2Pipeline = null;
    primCache.velocityPipeline = null;
    primCache.translucentPipeline = null;
    primCache._pipelineNeedsRefetch = true;
  }
  return effectiveCullDisabled;
}

export function setupWebGPUModelNode(
  frame: ModelFrameSetupState,
  nodeIdx: number,
): ModelNodeIterationState | null {
  const {
    model,
    frameState,
    pipelineWarmupOnly,
    context,
    resetTemporalHistory,
    preparationWork,
    device,
    cache,
    pipelineCache,
    modelMatrix,
    commandBoundingVolume,
    idlDuplicateActive,
    idlShiftAmount2D,
    runtimeNodes,
  } = frame;
  let modelLightSlice = frame.modelLightSlice;

  try {
    for (let _step = 0; _step < 1; _step++) {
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
      const transformIsIdentity =
        project2DActive || computedTransformIsIdentity;
      const nodeModelMatrix = transformIsIdentity
        ? modelMatrix
        : Matrix4.multiplyTransformation(
            modelMatrix,
            computedTransform,
            scratchNodeModelMatrix,
          );
      // Lazily resolved at the first emitted caster for this node. A transformed
      // node owns a distinct UB; identity nodes reuse the root-host memo above.
      const nodeShadowCastUniformReady = false;
      // eslint-disable-next-line no-unassigned-vars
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
      // eslint-disable-next-line no-unassigned-vars
      let nodeCameraBG: GPUBindGroup | null | undefined;
      // The group-0 dynamic offset that pairs with `nodeCameraBG`. Every command
      // variant built for this node (color, IDL duplicate, classifier second
      // pass, pick and its variants, velocity, silhouette, translucent twin)
      // shares this one array; it is never mutated after the arena returns it,
      // so sharing the reference is allocation-free and safe.
      // eslint-disable-next-line no-unassigned-vars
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

      const isNegativeScale =
        Matrix3.determinant(
          Matrix4.getMatrix3(nodeModelMatrix, scratchCullUpperLeft),
        ) < 0.0;
      const frontFace: GPUFrontFace = isNegativeScale ? "cw" : "ccw";

      return {
        nodeIdx,
        runtimeNode,
        prims,
        transformIsIdentity,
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
        nodeIdlCameraBG,
        nodeIdlCameraOffsets,
        nodeIdlModelMatrix2D,
        nodeIdlBoundingSphere2D,
        nodeCameraBG,
        nodeCameraOffsets,
        nodeShadowCastUniformReady,
        nodeShadowCastModelUB,
      };
    }
    return null;
  } finally {
    frame.modelLightSlice = modelLightSlice;
  }
}

export function finalizeWebGPUModelNode(
  frame: ModelFrameSetupState,
  node: ModelNodeIterationState,
): void {
  const { pipelineWarmupOnly, cache } = frame;
  const { nodeIdx, transformIsIdentity, nodeModelMatrix } = node;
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
