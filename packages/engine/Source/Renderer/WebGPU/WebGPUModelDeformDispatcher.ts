/// <reference types="@webgpu/types" />
/**
 * Compute glTF mesh deformation pre-pass dispatcher (`ModelDeformPrepass.wgsl`).
 *
 * Evaluates unbounded morph target deltas (`> 8` targets via storage weight
 * buffers) and 4-joint linear-blend skinning for both the current frame and
 * the previous frame's TAA velocity pose once per animated primitive per frame.
 * Shadow cascades, depth pre-pass, main PBR shading, and motion-vector passes
 * then read the single deformed output buffer (`16` floats / `64` bytes per
 * vertex: `currPos`, `currNormal`, `currTangent`, `prevPos`) instead of
 * re-evaluating morph and skinning loops in every vertex stage.
 *
 * @private
 * @module WebGPUModelDeformDispatcher
 */

import { defined } from "@cesium/core";
import ModelDeformPrepassSource from "../../Shaders/WebGPU/Compute/ModelDeformPrepass.js";
import { packMorphTargetDeltas } from "./WebGPUModelMorphTargets.js";
import { getAvailableFrameCommandEncoder } from "./WebGPUFrameCommandEncoder.js";
import type { WebGPUComputePipelineCache } from "./WebGPUComputePipelineCache.js";
import {
  makeBindGroupLayout,
  storageBuffer,
  uniformBuffer,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
import { getDeviceRuntimeCapabilities } from "./WebGPUDeviceRuntimeCapabilities.js";
import { shouldPackModelNormalsTangents } from "./WebGPUModelVertexPacking.js";

const DEFORM_VERTEX_FLOATS = 16;
const DEFORM_VERTEX_BYTES = DEFORM_VERTEX_FLOATS * 4;
const FLAG_HAS_NORMALS = 1;
const FLAG_HAS_TANGENTS = 2;
const FLAG_HAS_SKINNING = 4;
const FLAG_PACK_SNORM10_10_10_2 = 8;

export interface ModelDeformGeometryInput {
  vertexCount: number;
  positions: Float32Array;
  normals?: Float32Array | null;
  tangents?: Float32Array | null;
  /** Packed morph target deltas matching WebGPUModelMorphTargets 12-float stride per vertex per target */
  morphDeltas?: Float32Array | null;
  morphTargetCount?: number;
  /** 4 joint indices per vertex */
  jointIndices?: Uint32Array | Uint16Array | Uint8Array | null;
  /** 4 joint weights per vertex */
  jointWeights?: Float32Array | null;
  jointCount?: number;
}

export interface ModelDeformPoseInput {
  morphWeights?: ArrayLike<number> | null;
  jointMatrices?: Float32Array | null;
  resetPreviousToCurrent?: boolean;
}

export interface ModelDeformPrimitiveHandle {
  readonly vertexCount: number;
  readonly morphTargetCount: number;
  readonly jointCount: number;
  readonly morphDeltasBuffer: GPUBuffer;
  readonly deformedBuffer: GPUBuffer;
  readonly positionBuffer: GPUBuffer;
  readonly normalBuffer: GPUBuffer;
  readonly tangentBuffer: GPUBuffer;
  readonly positionVertexBuffer: { readonly buffer: GPUBuffer };
  readonly normalVertexBuffer: { readonly buffer: GPUBuffer };
  readonly tangentVertexBuffer: { readonly buffer: GPUBuffer };
  destroy(): void;
}

interface InternalDeformRecord {
  vertexCount: number;
  morphTargetCount: number;
  jointCount: number;
  flags: number;
  paramsBuffer: GPUBuffer;
  basePositionsBuffer: GPUBuffer;
  baseNormalsBuffer: GPUBuffer;
  baseTangentsBuffer: GPUBuffer;
  morphDeltasBuffer: GPUBuffer;
  currMorphWeightsBuffer: GPUBuffer;
  prevMorphWeightsBuffer: GPUBuffer;
  jointIndicesBuffer: GPUBuffer;
  jointWeightsBuffer: GPUBuffer;
  currJointMatricesBuffer: GPUBuffer;
  prevJointMatricesBuffer: GPUBuffer;
  deformedBuffer: GPUBuffer;
  positionBuffer: GPUBuffer;
  normalBuffer: GPUBuffer;
  tangentBuffer: GPUBuffer;
  bindGroup: GPUBindGroup;
  unpackBindGroup: GPUBindGroup;
  currWeightsCpu: Float32Array;
  prevWeightsCpu: Float32Array;
  currJointsCpu: Float32Array;
  prevJointsCpu: Float32Array;
  prevWeightsMatchCurr: boolean;
  prevJointsMatchCurr: boolean;
  seeded: boolean;
  destroyed: boolean;
}

export class WebGPUModelDeformDispatcher {
  private _device: GPUDevice;
  private _computeCache: WebGPUComputePipelineCache | null;
  private _bgl: GPUBindGroupLayout | null = null;
  private _unpackBgl: GPUBindGroupLayout | null = null;
  private _pipeline: GPUComputePipeline | null = null;
  private _unpackPipeline: GPUComputePipeline | null = null;
  private _placeholderBuffer: GPUBuffer | null = null;
  private _activeBatchPass: GPUComputePassEncoder | null = null;
  private _initialized = false;
  private _isDestroyed = false;
  private _dispatches = 0;

  constructor(
    device: GPUDevice,
    options: { computePipelineCache?: WebGPUComputePipelineCache | null } = {},
  ) {
    this._device = device;
    this._computeCache = options.computePipelineCache ?? null;
  }

  get device(): GPUDevice {
    return this._device;
  }

  initialize(shaderSource: string = ModelDeformPrepassSource): void {
    if (this._initialized || this._isDestroyed) {
      return;
    }
    const module = this._device.createShaderModule({
      label: "ModelDeformPrepass_Shader",
      code: shaderSource,
    });

    this._bgl = makeBindGroupLayout(this._device, "ModelDeformPrepass_BGL", [
      uniformBuffer(0, Stage.COMPUTE),
      storageBuffer(1, Stage.COMPUTE, { readOnly: true }),
      storageBuffer(2, Stage.COMPUTE, { readOnly: true }),
      storageBuffer(3, Stage.COMPUTE, { readOnly: true }),
      storageBuffer(4, Stage.COMPUTE, { readOnly: true }),
      storageBuffer(5, Stage.COMPUTE, { readOnly: true }),
      storageBuffer(6, Stage.COMPUTE, { readOnly: true }),
      storageBuffer(7, Stage.COMPUTE, { readOnly: true }),
      storageBuffer(8, Stage.COMPUTE, { readOnly: true }),
      storageBuffer(9, Stage.COMPUTE, { readOnly: true }),
      storageBuffer(10, Stage.COMPUTE, { readOnly: true }),
      storageBuffer(11, Stage.COMPUTE),
    ]);

    const layout = this._device.createPipelineLayout({
      label: "ModelDeformPrepass_Layout",
      bindGroupLayouts: [this._bgl],
    });

    this._pipeline = this._computeCache
      ? this._computeCache.getOrCreateSync({
          name: "ModelDeformPrepass_deformVertices",
          layout,
          compute: { module, entryPoint: "deformVertices" },
        })
      : this._device.createComputePipeline({
          label: "ModelDeformPrepass_deformVertices",
          layout,
          compute: { module, entryPoint: "deformVertices" },
        });

    this._unpackBgl = makeBindGroupLayout(
      this._device,
      "ModelDeformPrepass_Unpack_BGL",
      [
        uniformBuffer(0, Stage.COMPUTE),
        storageBuffer(1, Stage.COMPUTE, { readOnly: true }),
        storageBuffer(2, Stage.COMPUTE),
        storageBuffer(3, Stage.COMPUTE),
        storageBuffer(4, Stage.COMPUTE),
      ],
    );
    const unpackLayout = this._device.createPipelineLayout({
      label: "ModelDeformPrepass_Unpack_Layout",
      bindGroupLayouts: [this._unpackBgl],
    });
    this._unpackPipeline = this._computeCache
      ? this._computeCache.getOrCreateSync({
          name: "ModelDeformPrepass_unpackDeformedStreams",
          layout: unpackLayout,
          compute: { module, entryPoint: "unpackDeformedStreams" },
        })
      : this._device.createComputePipeline({
          label: "ModelDeformPrepass_unpackDeformedStreams",
          layout: unpackLayout,
          compute: { module, entryPoint: "unpackDeformedStreams" },
        });

    this._placeholderBuffer = this._device.createBuffer({
      label: "ModelDeform_Placeholder64B",
      size: 64,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });

    this._initialized = true;
  }

  private _createUploadedStorageBuffer(
    label: string,
    data: Float32Array | Uint32Array,
  ): GPUBuffer {
    const byteLength = Math.max(16, Math.ceil(data.byteLength / 4) * 4);
    const buf = this._device.createBuffer({
      label,
      size: byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    if (data.byteLength > 0) {
      this._device.queue.writeBuffer(
        buf,
        0,
        data.buffer,
        data.byteOffset,
        data.byteLength,
      );
    }
    return buf;
  }

  /**
   * Upload static rest-pose attributes, morph deltas (supports arbitrary target
   * count `> 8`), and joint weights/indices for an animated glTF primitive.
   */
  createPrimitiveResources(
    geometry: ModelDeformGeometryInput,
  ): ModelDeformPrimitiveHandle {
    if (!this._initialized) {
      this.initialize();
    }
    const vCount = geometry.vertexCount;
    const targetCount = geometry.morphTargetCount ?? 0;
    const jointCount = geometry.jointCount ?? 0;

    const packNormalsTangents = shouldPackModelNormalsTangents(
      this._device,
      getDeviceRuntimeCapabilities(this._device).snorm1010102,
    );
    let flags = 0;
    if (geometry.normals && geometry.normals.length >= vCount * 3) {
      flags |= FLAG_HAS_NORMALS;
    }
    if (geometry.tangents && geometry.tangents.length >= vCount * 4) {
      flags |= FLAG_HAS_TANGENTS;
    }
    if (
      jointCount > 0 &&
      geometry.jointIndices &&
      geometry.jointIndices.length >= vCount * 4 &&
      geometry.jointWeights &&
      geometry.jointWeights.length >= vCount * 4
    ) {
      flags |= FLAG_HAS_SKINNING;
    }
    if (packNormalsTangents) {
      flags |= FLAG_PACK_SNORM10_10_10_2;
    }

    const paramsBuffer = this._device.createBuffer({
      label: "ModelDeform_Params",
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const paramsU32 = new Uint32Array([
      vCount >>> 0,
      targetCount >>> 0,
      jointCount >>> 0,
      flags >>> 0,
    ]);
    this._device.queue.writeBuffer(paramsBuffer, 0, paramsU32);

    const basePositionsBuffer = this._createUploadedStorageBuffer(
      "ModelDeform_BasePositions",
      geometry.positions,
    );
    const baseNormalsBuffer =
      flags & FLAG_HAS_NORMALS
        ? this._createUploadedStorageBuffer(
            "ModelDeform_BaseNormals",
            geometry.normals!,
          )
        : this._placeholderBuffer!;
    const baseTangentsBuffer =
      flags & FLAG_HAS_TANGENTS
        ? this._createUploadedStorageBuffer(
            "ModelDeform_BaseTangents",
            geometry.tangents!,
          )
        : this._placeholderBuffer!;
    const morphDeltasBuffer =
      targetCount > 0 && geometry.morphDeltas
        ? this._createUploadedStorageBuffer(
            "ModelDeform_MorphDeltas",
            geometry.morphDeltas,
          )
        : this._placeholderBuffer!;

    let jointIndicesU32: Uint32Array | null = null;
    if (flags & FLAG_HAS_SKINNING) {
      jointIndicesU32 =
        geometry.jointIndices instanceof Uint32Array
          ? geometry.jointIndices
          : Uint32Array.from(geometry.jointIndices!);
    }
    const jointIndicesBuffer = jointIndicesU32
      ? this._createUploadedStorageBuffer(
          "ModelDeform_JointIndices",
          jointIndicesU32,
        )
      : this._placeholderBuffer!;
    const jointWeightsBuffer =
      flags & FLAG_HAS_SKINNING
        ? this._createUploadedStorageBuffer(
            "ModelDeform_JointWeights",
            geometry.jointWeights!,
          )
        : this._placeholderBuffer!;

    const weightFloats = Math.max(4, targetCount);
    const currMorphWeightsBuffer = this._device.createBuffer({
      label: "ModelDeform_CurrMorphWeights",
      size: weightFloats * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const prevMorphWeightsBuffer = this._device.createBuffer({
      label: "ModelDeform_PrevMorphWeights",
      size: weightFloats * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });

    const jointFloats = Math.max(16, jointCount * 16);
    const currJointMatricesBuffer = this._device.createBuffer({
      label: "ModelDeform_CurrJoints",
      size: jointFloats * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const prevJointMatricesBuffer = this._device.createBuffer({
      label: "ModelDeform_PrevJoints",
      size: jointFloats * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });

    const streamUsage =
      GPUBufferUsage.STORAGE |
      GPUBufferUsage.VERTEX |
      GPUBufferUsage.COPY_SRC |
      GPUBufferUsage.COPY_DST;
    const deformedBuffer = this._device.createBuffer({
      label: "ModelDeform_OutputVertices",
      size: Math.max(64, vCount * DEFORM_VERTEX_BYTES),
      usage: streamUsage,
    });
    const positionBuffer = this._device.createBuffer({
      label: "ModelDeform_PositionStream",
      size: Math.max(16, vCount * 12),
      usage: streamUsage,
    });
    const normalBuffer = this._device.createBuffer({
      label: "ModelDeform_NormalStream",
      size: Math.max(16, vCount * (packNormalsTangents ? 4 : 12)),
      usage: streamUsage,
    });
    const tangentBuffer = this._device.createBuffer({
      label: "ModelDeform_TangentStream",
      size: Math.max(16, vCount * (packNormalsTangents ? 4 : 16)),
      usage: streamUsage,
    });

    const bindGroup = this._device.createBindGroup({
      label: "ModelDeform_BG",
      layout: this._bgl!,
      entries: [
        { binding: 0, resource: { buffer: paramsBuffer } },
        { binding: 1, resource: { buffer: basePositionsBuffer } },
        { binding: 2, resource: { buffer: baseNormalsBuffer } },
        { binding: 3, resource: { buffer: baseTangentsBuffer } },
        { binding: 4, resource: { buffer: morphDeltasBuffer } },
        { binding: 5, resource: { buffer: currMorphWeightsBuffer } },
        { binding: 6, resource: { buffer: prevMorphWeightsBuffer } },
        { binding: 7, resource: { buffer: jointIndicesBuffer } },
        { binding: 8, resource: { buffer: jointWeightsBuffer } },
        { binding: 9, resource: { buffer: currJointMatricesBuffer } },
        { binding: 10, resource: { buffer: prevJointMatricesBuffer } },
        { binding: 11, resource: { buffer: deformedBuffer } },
      ],
    });
    const unpackBindGroup = this._device.createBindGroup({
      label: "ModelDeform_Unpack_BG",
      layout: this._unpackBgl!,
      entries: [
        { binding: 0, resource: { buffer: paramsBuffer } },
        { binding: 1, resource: { buffer: deformedBuffer } },
        { binding: 2, resource: { buffer: positionBuffer } },
        { binding: 3, resource: { buffer: normalBuffer } },
        { binding: 4, resource: { buffer: tangentBuffer } },
      ],
    });

    const record: InternalDeformRecord = {
      vertexCount: vCount,
      morphTargetCount: targetCount,
      jointCount,
      flags,
      paramsBuffer,
      basePositionsBuffer,
      baseNormalsBuffer,
      baseTangentsBuffer,
      morphDeltasBuffer,
      currMorphWeightsBuffer,
      prevMorphWeightsBuffer,
      jointIndicesBuffer,
      jointWeightsBuffer,
      currJointMatricesBuffer,
      prevJointMatricesBuffer,
      deformedBuffer,
      positionBuffer,
      normalBuffer,
      tangentBuffer,
      bindGroup,
      unpackBindGroup,
      currWeightsCpu: new Float32Array(weightFloats),
      prevWeightsCpu: new Float32Array(weightFloats),
      currJointsCpu: new Float32Array(jointFloats),
      prevJointsCpu: new Float32Array(jointFloats),
      prevWeightsMatchCurr: false,
      prevJointsMatchCurr: false,
      seeded: false,
      destroyed: false,
    };

    const placeholder = this._placeholderBuffer;
    const positionVertexBuffer = Object.freeze({ buffer: positionBuffer });
    const normalVertexBuffer = Object.freeze({ buffer: normalBuffer });
    const tangentVertexBuffer = Object.freeze({ buffer: tangentBuffer });
    const handle: ModelDeformPrimitiveHandle & {
      _record: InternalDeformRecord;
    } = {
      _record: record,
      positionVertexBuffer,
      normalVertexBuffer,
      tangentVertexBuffer,
      get vertexCount() {
        return record.vertexCount;
      },
      get morphTargetCount() {
        return record.morphTargetCount;
      },
      get jointCount() {
        return record.jointCount;
      },
      get morphDeltasBuffer() {
        return record.morphDeltasBuffer;
      },
      get deformedBuffer() {
        return record.deformedBuffer;
      },
      get positionBuffer() {
        return record.positionBuffer;
      },
      get normalBuffer() {
        return record.normalBuffer;
      },
      get tangentBuffer() {
        return record.tangentBuffer;
      },
      destroy() {
        if (record.destroyed) {
          return;
        }
        record.destroyed = true;
        for (const b of [
          record.paramsBuffer,
          record.basePositionsBuffer,
          record.baseNormalsBuffer,
          record.baseTangentsBuffer,
          record.morphDeltasBuffer,
          record.currMorphWeightsBuffer,
          record.prevMorphWeightsBuffer,
          record.jointIndicesBuffer,
          record.jointWeightsBuffer,
          record.currJointMatricesBuffer,
          record.prevJointMatricesBuffer,
          record.deformedBuffer,
          record.positionBuffer,
          record.normalBuffer,
          record.tangentBuffer,
        ]) {
          if (b !== placeholder) {
            b.destroy();
          }
        }
      },
    };
    return handle;
  }

  /**
   * Open a shared compute pass so consecutive `dispatchDeform` calls in the
   * same frame avoid per-primitive `beginComputePass` overhead.
   */
  beginBatch(encoder: GPUCommandEncoder): GPUComputePassEncoder | null {
    if (!this._initialized || this._isDestroyed) {
      return null;
    }
    if (!this._activeBatchPass) {
      this._activeBatchPass = encoder.beginComputePass({
        label: "ModelDeformPrepass_Batch",
      });
    }
    return this._activeBatchPass;
  }

  /**
   * Close the shared compute pass opened by `beginBatch`.
   */
  endBatch(): void {
    if (this._activeBatchPass) {
      this._activeBatchPass.end();
      this._activeBatchPass = null;
    }
  }

  /**
   * Update current/previous pose weights & joint matrices and encode the
   * compute deformation pre-pass once for this frame.
   */
  dispatchDeform(
    encoder: GPUCommandEncoder,
    handle: ModelDeformPrimitiveHandle,
    pose: ModelDeformPoseInput,
    sharedPass?: GPUComputePassEncoder | null,
  ): boolean {
    const rec = (
      handle as ModelDeformPrimitiveHandle & { _record?: InternalDeformRecord }
    )._record;
    if (!this._initialized || this._isDestroyed || !rec || rec.destroyed) {
      return false;
    }

    const resetPrev = !rec.seeded || pose.resetPreviousToCurrent === true;

    let weightsChanged = !rec.seeded;
    if (rec.morphTargetCount > 0) {
      const incoming = pose.morphWeights;
      const n = incoming ? Math.min(incoming.length, rec.morphTargetCount) : 0;
      for (let i = 0; i < rec.morphTargetCount; i++) {
        const nextW = i < n ? incoming![i] : 0;
        if (rec.currWeightsCpu[i] !== nextW) {
          weightsChanged = true;
          break;
        }
      }
      if (!resetPrev && weightsChanged) {
        rec.prevWeightsCpu.set(rec.currWeightsCpu);
      }
      if (weightsChanged) {
        rec.currWeightsCpu.fill(0);
        for (let i = 0; i < n; i++) {
          rec.currWeightsCpu[i] = incoming![i];
        }
      }
    }

    let jointsChanged = !rec.seeded;
    if (rec.jointCount > 0) {
      const incomingJ = pose.jointMatrices;
      const n = incomingJ ? Math.min(incomingJ.length, rec.jointCount * 16) : 0;
      if (incomingJ) {
        for (let i = 0; i < n; i++) {
          if (rec.currJointsCpu[i] !== incomingJ[i]) {
            jointsChanged = true;
            break;
          }
        }
      }
      if (!resetPrev && jointsChanged) {
        rec.prevJointsCpu.set(rec.currJointsCpu);
      }
      if (jointsChanged && incomingJ) {
        rec.currJointsCpu.set(incomingJ.subarray(0, n));
      }
    }

    if (resetPrev) {
      rec.prevWeightsCpu.set(rec.currWeightsCpu);
      rec.prevJointsCpu.set(rec.currJointsCpu);
      rec.seeded = true;
    }

    if (rec.morphTargetCount > 0) {
      if (weightsChanged || resetPrev) {
        this._device.queue.writeBuffer(
          rec.currMorphWeightsBuffer,
          0,
          rec.currWeightsCpu,
        );
        this._device.queue.writeBuffer(
          rec.prevMorphWeightsBuffer,
          0,
          rec.prevWeightsCpu,
        );
        rec.prevWeightsMatchCurr = resetPrev;
      } else if (!rec.prevWeightsMatchCurr) {
        rec.prevWeightsCpu.set(rec.currWeightsCpu);
        this._device.queue.writeBuffer(
          rec.prevMorphWeightsBuffer,
          0,
          rec.prevWeightsCpu,
        );
        rec.prevWeightsMatchCurr = true;
      }
    }
    if (rec.jointCount > 0) {
      if (jointsChanged || resetPrev) {
        this._device.queue.writeBuffer(
          rec.currJointMatricesBuffer,
          0,
          rec.currJointsCpu,
        );
        this._device.queue.writeBuffer(
          rec.prevJointMatricesBuffer,
          0,
          rec.prevJointsCpu,
        );
        rec.prevJointsMatchCurr = resetPrev;
      } else if (!rec.prevJointsMatchCurr) {
        rec.prevJointsCpu.set(rec.currJointsCpu);
        this._device.queue.writeBuffer(
          rec.prevJointMatricesBuffer,
          0,
          rec.prevJointsCpu,
        );
        rec.prevJointsMatchCurr = true;
      }
    }

    const workgroups = Math.ceil(rec.vertexCount / 256);
    const activeShared = sharedPass ?? this._activeBatchPass;
    const ownsPass = !activeShared;
    const pass =
      activeShared ?? encoder.beginComputePass({ label: "ModelDeformPrepass" });
    pass.setPipeline(this._pipeline!);
    pass.setBindGroup(0, rec.bindGroup);
    pass.dispatchWorkgroups(workgroups, 1, 1);
    pass.setPipeline(this._unpackPipeline!);
    pass.setBindGroup(0, rec.unpackBindGroup);
    pass.dispatchWorkgroups(workgroups, 1, 1);
    if (ownsPass) {
      pass.end();
    }

    this._dispatches++;
    return true;
  }

  getStatistics(): { initialized: boolean; dispatches: number } {
    return {
      initialized: this._initialized,
      dispatches: this._dispatches,
    };
  }

  destroy(): void {
    if (this._isDestroyed) {
      return;
    }
    this._placeholderBuffer?.destroy();
    this._placeholderBuffer = null;
    this._initialized = false;
    this._isDestroyed = true;
  }
}

export function maybeRunModelPrimitiveComputeDeform(options: {
  device: GPUDevice;
  context: unknown;
  model: unknown;
  cache: {
    deformDispatcher?: WebGPUModelDeformDispatcher | null;
    nodes: Record<string, { packedJointMatrices?: Float32Array | null }>;
  };
  primCache: {
    deformHandle?: ModelDeformPrimitiveHandle | null;
    deformDispatches?: number;
  };
  nodeIdx: number;
  geometry: {
    vertexCount: number;
    morphTargetCount: number;
    positionData?: Float32Array | null;
    normalData?: Float32Array | null;
    tangentData?: Float32Array | null;
    morphTargets?: ReadonlyArray<{
      positionData?: Float32Array | null;
      normalData?: Float32Array | null;
      tangentData?: Float32Array | null;
    }> | null;
    morphTargetDeltas?: Float32Array | null;
    joints0Data?: Uint32Array | Uint16Array | Uint8Array | null;
    weights0Data?: Float32Array | null;
  };
  primHasMorphTargets: boolean;
  primHasSkinning: boolean;
  morphWeights?: ArrayLike<number> | null;
  resetTemporalHistory: boolean;
  pipelineWarmupOnly: boolean;
}): boolean {
  const {
    device,
    context,
    model,
    cache,
    primCache,
    nodeIdx,
    geometry,
    primHasMorphTargets,
    primHasSkinning,
    morphWeights,
    resetTemporalHistory,
    pipelineWarmupOnly,
  } = options;
  const enableComputeDeform =
    ((model as { enableComputeDeform?: boolean }).enableComputeDeform ===
      true ||
      geometry.morphTargetCount > 8) &&
    (primHasMorphTargets || primHasSkinning) &&
    defined(geometry.positionData) &&
    typeof device.createComputePipeline === "function";
  if (!enableComputeDeform) {
    return false;
  }
  if (pipelineWarmupOnly) {
    return Boolean(primCache.deformHandle);
  }
  if (!cache.deformDispatcher) {
    const ctxCache =
      (
        context as {
          webgpuComputePipelineCache?: WebGPUComputePipelineCache | null;
        }
      )?.webgpuComputePipelineCache ?? null;
    cache.deformDispatcher = new WebGPUModelDeformDispatcher(device, {
      computePipelineCache: ctxCache,
    });
  }
  if (!primCache.deformHandle) {
    const nodeCacheSlot = cache.nodes[String(nodeIdx)];
    const jointCount = nodeCacheSlot?.packedJointMatrices
      ? Math.floor(nodeCacheSlot.packedJointMatrices.length / 16)
      : 0;
    const resolvedMorphDeltas =
      geometry.morphTargetDeltas ??
      (Array.isArray(geometry.morphTargets) &&
      geometry.morphTargets.length > 0 &&
      geometry.morphTargetCount > 0
        ? (
            packMorphTargetDeltas as (
              targets: ReadonlyArray<{
                positionData?: Float32Array | null;
                normalData?: Float32Array | null;
                tangentData?: Float32Array | null;
              }>,
              targetCount: number,
              vertexCount: number,
            ) => Float32Array
          )(
            geometry.morphTargets,
            Math.min(geometry.morphTargetCount, geometry.morphTargets.length),
            geometry.vertexCount,
          )
        : null);
    primCache.deformHandle = cache.deformDispatcher.createPrimitiveResources({
      vertexCount: geometry.vertexCount,
      positions: geometry.positionData!,
      normals: geometry.normalData ?? null,
      tangents: geometry.tangentData ?? null,
      morphDeltas: resolvedMorphDeltas,
      morphTargetCount: geometry.morphTargetCount,
      jointIndices: geometry.joints0Data ?? null,
      jointWeights: geometry.weights0Data ?? null,
      jointCount,
    });
  }
  const frameEncoder = getAvailableFrameCommandEncoder(context);
  const deformEncoder =
    frameEncoder ??
    device.createCommandEncoder({ label: "ModelDeformPrepass_Encoder" });
  const nodeJointMats =
    cache.nodes[String(nodeIdx)]?.packedJointMatrices ?? null;
  const ok = cache.deformDispatcher.dispatchDeform(
    deformEncoder,
    primCache.deformHandle,
    {
      morphWeights: morphWeights ?? null,
      jointMatrices: nodeJointMats,
      resetPreviousToCurrent: resetTemporalHistory,
    },
  );
  if (ok) {
    primCache.deformDispatches = (primCache.deformDispatches ?? 0) + 1;
  }
  if (!frameEncoder) {
    device.queue.submit([deformEncoder.finish()]);
  }
  return ok;
}

export default WebGPUModelDeformDispatcher;
