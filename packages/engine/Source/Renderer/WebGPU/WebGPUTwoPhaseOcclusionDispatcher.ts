/// <reference types="@webgpu/types" />
/**
 * Two-phase zero-readback GPU Hi-Z occlusion culling and indirect multi-draw
 * compaction dispatcher.
 *
 * Eliminates CPU `mapAsync` visibility readbacks and 1-frame disocclusion lag by
 * splitting draw submission across two GPU-filtered indirect batches in the same
 * frame:
 *   - Phase 1: Compacts draws that were visible in the previous frame
 *     (`prevVisibility != 0`, or all draws on cold start / camera cut) into
 *     `phase1IndirectBuffer` so occluders populate the current frame's depth buffer.
 *   - Phase 2: Builds the Hi-Z mip pyramid from Phase-1 depth, evaluates
 *     `OcclusionTest.wgsl` into `currVisibility`, selects newly disoccluded draws
 *     (`prevVisibility == 0 && currVisibility != 0`), runs `WebGPUDecoupledScan`
 *     prefix sum, and scatters surviving draws into `phase2IndirectBuffer` while
 *     advancing `prevVisibility = currVisibility` via `copyBufferToBuffer`.
 *
 * Also exposes `encodeSinglePhaseGpuGate` for single-pass indirect batches that
 * zero `instanceCount` on occluded commands without reallocating draw order.
 *
 * @private
 * @module WebGPUTwoPhaseOcclusionDispatcher
 */

import IndirectDrawCompactionSource from "../../Shaders/WebGPU/Compute/IndirectDrawCompaction.js";
import DecoupledLookbackScanSource from "../../Shaders/WebGPU/Compute/DecoupledLookbackScan.js";
import { WebGPUDecoupledScan } from "./WebGPUDecoupledScan.js";
import type { WebGPUHiZOcclusionDispatcher } from "./WebGPUHiZOcclusionDispatcher.js";
import type { WebGPUComputePipelineCache } from "./WebGPUComputePipelineCache.js";
import {
  makeBindGroupLayout,
  storageBuffer,
  uniformBuffer,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";

const PARAMS_STRIDE = 256; // WebGPU minUniformBufferOffsetAlignment
const PARAMS_SLOTS = 4; // Phase 0 split, Phase 0 compact, Phase 1 split/gate, Phase 1 compact

export interface TwoPhaseCompactionOutput {
  indirectBuffer: GPUBuffer;
  countsBuffer: GPUBuffer;
  maxDraws: number;
  strideInBytes: number;
}

export interface TwoPhaseOcclusionStats {
  initialized: boolean;
  capacity: number;
  phase1Dispatches: number;
  phase2Dispatches: number;
  singlePhaseGates: number;
  seedFrames: number;
}

export class WebGPUTwoPhaseOcclusionDispatcher {
  private _device: GPUDevice;
  private _scanner: WebGPUDecoupledScan;
  private _computeCache: WebGPUComputePipelineCache | null = null;
  private _initialized = false;
  private _isDestroyed = false;

  private _bgl: GPUBindGroupLayout | null = null;
  private _resetPipeline: GPUComputePipeline | null = null;
  private _gatePipeline: GPUComputePipeline | null = null;
  private _splitPipeline: GPUComputePipeline | null = null;
  private _compactPipeline: GPUComputePipeline | null = null;

  private _paramsBuffer: GPUBuffer | null = null;
  private _paramsScratch = new Uint32Array((PARAMS_STRIDE * PARAMS_SLOTS) / 4);

  private _capacity = 0;
  private _strideWords = 5;
  private _seedHistoryNextFrame = true;

  private _prevVisibilityBuffer: GPUBuffer | null = null;
  private _dummyVisibilityBuffer: GPUBuffer | null = null;
  private _flagsBuffer: GPUBuffer | null = null;
  private _prefixBuffer: GPUBuffer | null = null;

  private _phase1IndirectBuffer: GPUBuffer | null = null;
  private _phase1CountsBuffer: GPUBuffer | null = null;
  private _phase2IndirectBuffer: GPUBuffer | null = null;
  private _phase2CountsBuffer: GPUBuffer | null = null;

  private _phase1Dispatches = 0;
  private _phase2Dispatches = 0;
  private _singlePhaseGates = 0;
  private _seedFrames = 0;

  constructor(
    device: GPUDevice,
    options: { computePipelineCache?: WebGPUComputePipelineCache | null } = {},
  ) {
    this._device = device;
    this._computeCache = options.computePipelineCache ?? null;
    this._scanner = new WebGPUDecoupledScan(device, {
      label: "TwoPhaseOcclusionScan",
    });
  }

  get device(): GPUDevice {
    return this._device;
  }

  get isInitialized(): boolean {
    return this._initialized;
  }

  shouldRebuildForDevice(device: GPUDevice): boolean {
    return this._isDestroyed || this._device !== device;
  }

  async initialize(
    compactionShaderSource: string = IndirectDrawCompactionSource,
    scanShaderSource: string = DecoupledLookbackScanSource,
  ): Promise<void> {
    if (this._initialized || this._isDestroyed) {
      return;
    }

    await this._scanner.initialize(scanShaderSource);

    const module = this._device.createShaderModule({
      label: "IndirectDrawCompaction_Shader",
      code: compactionShaderSource,
    });

    this._bgl = makeBindGroupLayout(
      this._device,
      "IndirectDrawCompaction_BGL",
      [
        uniformBuffer(0, Stage.COMPUTE, { hasDynamicOffset: true }),
        storageBuffer(1, Stage.COMPUTE, { readOnly: true }),
        storageBuffer(2, Stage.COMPUTE, { readOnly: true }),
        storageBuffer(3, Stage.COMPUTE, { readOnly: true }),
        storageBuffer(4, Stage.COMPUTE, { readOnly: true }),
        storageBuffer(5, Stage.COMPUTE),
        storageBuffer(6, Stage.COMPUTE),
        storageBuffer(7, Stage.COMPUTE),
      ],
    );

    const layout = this._device.createPipelineLayout({
      label: "IndirectDrawCompaction_Layout",
      bindGroupLayouts: [this._bgl],
    });

    const buildPipeline = (entryPoint: string): GPUComputePipeline => {
      if (this._computeCache) {
        return this._computeCache.getOrCreateSync({
          name: `IndirectDrawCompaction_${entryPoint}`,
          layout,
          compute: { module, entryPoint },
        });
      }
      return this._device.createComputePipeline({
        label: `IndirectDrawCompaction_${entryPoint}`,
        layout,
        compute: { module, entryPoint },
      });
    };

    this._resetPipeline = buildPipeline("resetOutputCounts");
    this._gatePipeline = buildPipeline("gateIndirectInstanceCount");
    this._splitPipeline = buildPipeline("splitTwoPhaseFlags");
    this._compactPipeline = buildPipeline("compactVisibleDraws");

    this._paramsBuffer = this._device.createBuffer({
      label: "IndirectDrawCompaction_Params",
      size: PARAMS_STRIDE * PARAMS_SLOTS,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    this._initialized = true;
  }

  /**
   * Reset history so the next Phase-1 dispatch treats all draw commands as
   * visible (used on camera teleport, scene mode transition, or buffer resize).
   */
  invalidateHistory(): void {
    this._seedHistoryNextFrame = true;
  }

  ensureCapacity(drawCount: number, indexed: boolean = true): void {
    const strideWords = indexed ? 5 : 4;
    if (
      drawCount <= this._capacity &&
      strideWords === this._strideWords &&
      this._prevVisibilityBuffer
    ) {
      return;
    }

    let nextCap = Math.max(256, this._capacity);
    while (nextCap < drawCount) {
      nextCap *= 2;
    }

    this._destroyTransientBuffers();
    this._capacity = nextCap;
    this._strideWords = strideWords;
    this._seedHistoryNextFrame = true;
    this._scanner.ensureCapacity(nextCap);

    const visBytes = nextCap * 4;
    const indirectBytes = nextCap * strideWords * 4;

    this._prevVisibilityBuffer = this._device.createBuffer({
      label: "TwoPhase_PrevVisibility",
      size: visBytes,
      usage:
        GPUBufferUsage.STORAGE |
        GPUBufferUsage.COPY_DST |
        GPUBufferUsage.COPY_SRC,
    });
    this._dummyVisibilityBuffer = this._device.createBuffer({
      label: "TwoPhase_DummyVisibility",
      size: visBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this._flagsBuffer = this._device.createBuffer({
      label: "TwoPhase_Flags",
      size: visBytes,
      usage:
        GPUBufferUsage.STORAGE |
        GPUBufferUsage.COPY_DST |
        GPUBufferUsage.COPY_SRC,
    });
    this._prefixBuffer = this._device.createBuffer({
      label: "TwoPhase_InclusivePrefix",
      size: visBytes,
      usage:
        GPUBufferUsage.STORAGE |
        GPUBufferUsage.COPY_DST |
        GPUBufferUsage.COPY_SRC,
    });

    const indirectUsage =
      GPUBufferUsage.INDIRECT |
      GPUBufferUsage.STORAGE |
      GPUBufferUsage.COPY_SRC |
      GPUBufferUsage.COPY_DST;
    const countsUsage =
      GPUBufferUsage.INDIRECT |
      GPUBufferUsage.STORAGE |
      GPUBufferUsage.COPY_SRC |
      GPUBufferUsage.COPY_DST;

    this._phase1IndirectBuffer = this._device.createBuffer({
      label: "TwoPhase_Phase1Indirect",
      size: indirectBytes,
      usage: indirectUsage,
    });
    this._phase1CountsBuffer = this._device.createBuffer({
      label: "TwoPhase_Phase1Counts",
      size: 16,
      usage: countsUsage,
    });
    this._phase2IndirectBuffer = this._device.createBuffer({
      label: "TwoPhase_Phase2Indirect",
      size: indirectBytes,
      usage: indirectUsage,
    });
    this._phase2CountsBuffer = this._device.createBuffer({
      label: "TwoPhase_Phase2Counts",
      size: 16,
      usage: countsUsage,
    });
  }

  private _writeSlotParams(
    slot: number,
    drawCount: number,
    strideWords: number,
    phase: number,
    seedAllVisible: boolean,
  ): number {
    const byteOffset = slot * PARAMS_STRIDE;
    const wordOffset = byteOffset / 4;
    this._paramsScratch[wordOffset + 0] = drawCount >>> 0;
    this._paramsScratch[wordOffset + 1] = strideWords >>> 0;
    this._paramsScratch[wordOffset + 2] = phase >>> 0;
    this._paramsScratch[wordOffset + 3] = seedAllVisible ? 1 : 0;
    this._device.queue.writeBuffer(
      this._paramsBuffer!,
      byteOffset,
      this._paramsScratch.buffer,
      byteOffset,
      16,
    );
    return byteOffset;
  }

  /**
   * Encode Phase 1: compact draws visible in the previous frame into a dense
   * indirect buffer with zero CPU readback.
   */
  encodePhase1Compaction(
    encoder: GPUCommandEncoder,
    sourceIndirectBuffer: GPUBuffer,
    drawCount: number,
    indexed: boolean = true,
  ): TwoPhaseCompactionOutput | null {
    if (!this._initialized || this._isDestroyed || drawCount <= 0) {
      return null;
    }
    this.ensureCapacity(drawCount, indexed);
    const strideWords = indexed ? 5 : 4;
    const seed = this._seedHistoryNextFrame;
    if (seed) {
      this._seedFrames++;
    }

    const dynOffset = this._writeSlotParams(0, drawCount, strideWords, 0, seed);
    const bg = this._device.createBindGroup({
      label: "TwoPhase_Phase1_BG",
      layout: this._bgl!,
      entries: [
        {
          binding: 0,
          resource: {
            buffer: this._paramsBuffer!,
            offset: 0,
            size: 16,
          },
        },
        { binding: 1, resource: { buffer: sourceIndirectBuffer } },
        { binding: 2, resource: { buffer: this._prevVisibilityBuffer! } },
        { binding: 3, resource: { buffer: this._dummyVisibilityBuffer! } },
        { binding: 4, resource: { buffer: this._prefixBuffer! } },
        { binding: 5, resource: { buffer: this._flagsBuffer! } },
        { binding: 6, resource: { buffer: this._phase1IndirectBuffer! } },
        { binding: 7, resource: { buffer: this._phase1CountsBuffer! } },
      ],
    });

    const workgroups = Math.ceil(drawCount / 256);
    const splitPass = encoder.beginComputePass({
      label: "TwoPhase_Phase1_Split",
    });
    splitPass.setPipeline(this._resetPipeline!);
    splitPass.setBindGroup(0, bg, [dynOffset]);
    splitPass.dispatchWorkgroups(1, 1, 1);
    splitPass.setPipeline(this._splitPipeline!);
    splitPass.setBindGroup(0, bg, [dynOffset]);
    splitPass.dispatchWorkgroups(workgroups, 1, 1);
    splitPass.end();

    const scanned = this._scanner.dispatch(
      encoder,
      this._flagsBuffer!,
      this._prefixBuffer!,
      drawCount,
    );
    if (!scanned) {
      return null;
    }

    const compactPass = encoder.beginComputePass({
      label: "TwoPhase_Phase1_Compact",
    });
    compactPass.setPipeline(this._compactPipeline!);
    compactPass.setBindGroup(0, bg, [dynOffset]);
    compactPass.dispatchWorkgroups(workgroups, 1, 1);
    compactPass.end();

    this._phase1Dispatches++;
    return {
      indirectBuffer: this._phase1IndirectBuffer!,
      countsBuffer: this._phase1CountsBuffer!,
      maxDraws: drawCount,
      strideInBytes: strideWords * 4,
    };
  }

  /**
   * Encode Phase 2: build the Hi-Z pyramid from Phase-1 depth, dispatch RTE
   * occlusion into `currVisibility`, compact newly disoccluded draws
   * (`prev == 0 && curr != 0`), and advance `prevVisibility = currVisibility`.
   */
  encodePhase2Disocclusion(
    encoder: GPUCommandEncoder,
    hiZDispatcher: WebGPUHiZOcclusionDispatcher,
    depthTextureView: GPUTextureView,
    soa: {
      centerX: Float32Array;
      centerY: Float32Array;
      centerZ: Float32Array;
      centerX64?: Float64Array;
      centerY64?: Float64Array;
      centerZ64?: Float64Array;
      radius: Float32Array;
      count: number;
    },
    occlusionParams: {
      viewProjection: ArrayLike<number>;
      screenWidth: number;
      screenHeight: number;
      nearPlane: number;
      farPlane: number;
      logDepthEnabled?: boolean;
      reverseZ?: boolean;
      logDepthFactor?: number;
      projScaleY?: number;
      cameraPosition?: { x: number; y: number; z: number };
      mip0IsDepthFormat?: boolean;
    },
    sourceIndirectBuffer: GPUBuffer,
    drawCount: number,
    frameId: number = -1,
    indexed: boolean = true,
  ): TwoPhaseCompactionOutput | null {
    if (
      !this._initialized ||
      this._isDestroyed ||
      drawCount <= 0 ||
      soa.count < drawCount
    ) {
      return null;
    }
    this.ensureCapacity(drawCount, indexed);

    hiZDispatcher.setDepthTexture(
      depthTextureView,
      occlusionParams.mip0IsDepthFormat !== false,
    );
    if (!hiZDispatcher.buildHiZPyramid(encoder, frameId)) {
      return null;
    }
    const currVisBuffer = hiZDispatcher.dispatchOcclusionGpuOnly(
      encoder,
      soa,
      occlusionParams,
    );
    if (!currVisBuffer) {
      return null;
    }

    const strideWords = indexed ? 5 : 4;
    const seed = this._seedHistoryNextFrame;
    const dynOffset = this._writeSlotParams(1, drawCount, strideWords, 1, seed);

    const bg = this._device.createBindGroup({
      label: "TwoPhase_Phase2_BG",
      layout: this._bgl!,
      entries: [
        {
          binding: 0,
          resource: {
            buffer: this._paramsBuffer!,
            offset: 0,
            size: 16,
          },
        },
        { binding: 1, resource: { buffer: sourceIndirectBuffer } },
        { binding: 2, resource: { buffer: this._prevVisibilityBuffer! } },
        { binding: 3, resource: { buffer: currVisBuffer } },
        { binding: 4, resource: { buffer: this._prefixBuffer! } },
        { binding: 5, resource: { buffer: this._flagsBuffer! } },
        { binding: 6, resource: { buffer: this._phase2IndirectBuffer! } },
        { binding: 7, resource: { buffer: this._phase2CountsBuffer! } },
      ],
    });

    const workgroups = Math.ceil(drawCount / 256);
    const splitPass = encoder.beginComputePass({
      label: "TwoPhase_Phase2_Split",
    });
    splitPass.setPipeline(this._resetPipeline!);
    splitPass.setBindGroup(0, bg, [dynOffset]);
    splitPass.dispatchWorkgroups(1, 1, 1);
    splitPass.setPipeline(this._splitPipeline!);
    splitPass.setBindGroup(0, bg, [dynOffset]);
    splitPass.dispatchWorkgroups(workgroups, 1, 1);
    splitPass.end();

    const scanned = this._scanner.dispatch(
      encoder,
      this._flagsBuffer!,
      this._prefixBuffer!,
      drawCount,
    );
    if (!scanned) {
      return null;
    }

    const compactPass = encoder.beginComputePass({
      label: "TwoPhase_Phase2_Compact",
    });
    compactPass.setPipeline(this._compactPipeline!);
    compactPass.setBindGroup(0, bg, [dynOffset]);
    compactPass.dispatchWorkgroups(workgroups, 1, 1);
    compactPass.end();

    // Advance temporal visibility history purely on GPU (zero CPU readback).
    encoder.copyBufferToBuffer(
      currVisBuffer,
      0,
      this._prevVisibilityBuffer!,
      0,
      drawCount * 4,
    );
    this._seedHistoryNextFrame = false;
    this._phase2Dispatches++;

    return {
      indirectBuffer: this._phase2IndirectBuffer!,
      countsBuffer: this._phase2CountsBuffer!,
      maxDraws: drawCount,
      strideInBytes: strideWords * 4,
    };
  }

  /**
   * Single-phase zero-readback GPU indirect gate: zeroes `instanceCount` on
   * occluded commands while preserving command slot indices.
   */
  encodeSinglePhaseGpuGate(
    encoder: GPUCommandEncoder,
    currVisibilityBuffer: GPUBuffer,
    sourceIndirectBuffer: GPUBuffer,
    drawCount: number,
    indexed: boolean = true,
  ): TwoPhaseCompactionOutput | null {
    if (!this._initialized || this._isDestroyed || drawCount <= 0) {
      return null;
    }
    this.ensureCapacity(drawCount, indexed);
    const strideWords = indexed ? 5 : 4;
    const dynOffset = this._writeSlotParams(
      2,
      drawCount,
      strideWords,
      0,
      false,
    );

    const bg = this._device.createBindGroup({
      label: "TwoPhase_SingleGate_BG",
      layout: this._bgl!,
      entries: [
        {
          binding: 0,
          resource: {
            buffer: this._paramsBuffer!,
            offset: 0,
            size: 16,
          },
        },
        { binding: 1, resource: { buffer: sourceIndirectBuffer } },
        { binding: 2, resource: { buffer: this._prevVisibilityBuffer! } },
        { binding: 3, resource: { buffer: currVisibilityBuffer } },
        { binding: 4, resource: { buffer: this._prefixBuffer! } },
        { binding: 5, resource: { buffer: this._flagsBuffer! } },
        { binding: 6, resource: { buffer: this._phase1IndirectBuffer! } },
        { binding: 7, resource: { buffer: this._phase1CountsBuffer! } },
      ],
    });

    const workgroups = Math.ceil(drawCount / 256);
    const pass = encoder.beginComputePass({
      label: "TwoPhase_SinglePhaseGate",
    });
    pass.setPipeline(this._resetPipeline!);
    pass.setBindGroup(0, bg, [dynOffset]);
    pass.dispatchWorkgroups(1, 1, 1);
    pass.setPipeline(this._gatePipeline!);
    pass.setBindGroup(0, bg, [dynOffset]);
    pass.dispatchWorkgroups(workgroups, 1, 1);
    pass.end();

    this._singlePhaseGates++;
    return {
      indirectBuffer: this._phase1IndirectBuffer!,
      countsBuffer: this._phase1CountsBuffer!,
      maxDraws: drawCount,
      strideInBytes: strideWords * 4,
    };
  }

  /**
   * Encode Phase 1 in-place slot gate: copies `sourceIndirectBuffer` into
   * `phase1IndirectBuffer` at identical slot indices `0 .. drawCount - 1`,
   * zeroing `instanceCount` on commands occluded in the previous frame so
   * multi-pipeline `executeBatchIndirect` runs retain exact positional alignment.
   */
  encodePhase1SlotGate(
    encoder: GPUCommandEncoder,
    sourceIndirectBuffer: GPUBuffer,
    drawCount: number,
    indexed: boolean = true,
  ): TwoPhaseCompactionOutput | null {
    if (!this._initialized || this._isDestroyed || drawCount <= 0) {
      return null;
    }
    this.ensureCapacity(drawCount, indexed);
    const strideWords = indexed ? 5 : 4;
    const seed = this._seedHistoryNextFrame;
    if (seed) {
      this._seedFrames++;
    }
    const dynOffset = this._writeSlotParams(0, drawCount, strideWords, 1, seed);
    const bg = this._device.createBindGroup({
      label: "TwoPhase_Phase1SlotGate_BG",
      layout: this._bgl!,
      entries: [
        {
          binding: 0,
          resource: { buffer: this._paramsBuffer!, offset: 0, size: 16 },
        },
        { binding: 1, resource: { buffer: sourceIndirectBuffer } },
        { binding: 2, resource: { buffer: this._prevVisibilityBuffer! } },
        { binding: 3, resource: { buffer: this._dummyVisibilityBuffer! } },
        { binding: 4, resource: { buffer: this._prefixBuffer! } },
        { binding: 5, resource: { buffer: this._flagsBuffer! } },
        { binding: 6, resource: { buffer: this._phase1IndirectBuffer! } },
        { binding: 7, resource: { buffer: this._phase1CountsBuffer! } },
      ],
    });
    const workgroups = Math.ceil(drawCount / 256);
    const pass = encoder.beginComputePass({ label: "TwoPhase_Phase1SlotGate" });
    pass.setPipeline(this._resetPipeline!);
    pass.setBindGroup(0, bg, [dynOffset]);
    pass.dispatchWorkgroups(1, 1, 1);
    pass.setPipeline(this._gatePipeline!);
    pass.setBindGroup(0, bg, [dynOffset]);
    pass.dispatchWorkgroups(workgroups, 1, 1);
    pass.end();
    this._phase1Dispatches++;
    return {
      indirectBuffer: this._phase1IndirectBuffer!,
      countsBuffer: this._phase1CountsBuffer!,
      maxDraws: drawCount,
      strideInBytes: strideWords * 4,
    };
  }

  /**
   * Encode Phase 2 in-place disocclusion slot gate after Phase-1 depth has been
   * rasterized: builds the Hi-Z pyramid from Phase-1 depth, evaluates RTE
   * occlusion into `currVisibility`, keeps `instanceCount` ONLY on newly
   * disoccluded slots (`!prevVis && currVis`) at their original slot offsets in
   * `phase2IndirectBuffer`, and advances `prevVisibility = currVisibility`.
   */
  encodePhase2SlotDisocclusion(
    encoder: GPUCommandEncoder,
    hiZDispatcher: WebGPUHiZOcclusionDispatcher,
    depthTextureView: GPUTextureView,
    soa: {
      centerX: Float32Array;
      centerY: Float32Array;
      centerZ: Float32Array;
      centerX64?: Float64Array;
      centerY64?: Float64Array;
      centerZ64?: Float64Array;
      radius: Float32Array;
      count: number;
    },
    occlusionParams: {
      viewProjection: ArrayLike<number>;
      screenWidth: number;
      screenHeight: number;
      nearPlane: number;
      farPlane: number;
      logDepthEnabled?: boolean;
      reverseZ?: boolean;
      logDepthFactor?: number;
      projScaleY?: number;
      cameraPosition?: { x: number; y: number; z: number };
      mip0IsDepthFormat?: boolean;
    },
    sourceIndirectBuffer: GPUBuffer,
    drawCount: number,
    frameId: number = -1,
    indexed: boolean = true,
  ): TwoPhaseCompactionOutput | null {
    if (
      !this._initialized ||
      this._isDestroyed ||
      drawCount <= 0 ||
      soa.count < drawCount
    ) {
      return null;
    }
    this.ensureCapacity(drawCount, indexed);
    hiZDispatcher.setDepthTexture(
      depthTextureView,
      occlusionParams.mip0IsDepthFormat !== false,
    );
    if (!hiZDispatcher.buildHiZPyramid(encoder, frameId)) {
      return null;
    }
    const currVisBuffer = hiZDispatcher.dispatchOcclusionGpuOnly(
      encoder,
      soa,
      occlusionParams,
    );
    if (!currVisBuffer) {
      return null;
    }
    const strideWords = indexed ? 5 : 4;
    const seed = this._seedHistoryNextFrame;
    const dynOffset = this._writeSlotParams(3, drawCount, strideWords, 2, seed);
    const bg = this._device.createBindGroup({
      label: "TwoPhase_Phase2SlotGate_BG",
      layout: this._bgl!,
      entries: [
        {
          binding: 0,
          resource: { buffer: this._paramsBuffer!, offset: 0, size: 16 },
        },
        { binding: 1, resource: { buffer: sourceIndirectBuffer } },
        { binding: 2, resource: { buffer: this._prevVisibilityBuffer! } },
        { binding: 3, resource: { buffer: currVisBuffer } },
        { binding: 4, resource: { buffer: this._prefixBuffer! } },
        { binding: 5, resource: { buffer: this._flagsBuffer! } },
        { binding: 6, resource: { buffer: this._phase2IndirectBuffer! } },
        { binding: 7, resource: { buffer: this._phase2CountsBuffer! } },
      ],
    });
    const workgroups = Math.ceil(drawCount / 256);
    const pass = encoder.beginComputePass({ label: "TwoPhase_Phase2SlotGate" });
    pass.setPipeline(this._resetPipeline!);
    pass.setBindGroup(0, bg, [dynOffset]);
    pass.dispatchWorkgroups(1, 1, 1);
    pass.setPipeline(this._gatePipeline!);
    pass.setBindGroup(0, bg, [dynOffset]);
    pass.dispatchWorkgroups(workgroups, 1, 1);
    pass.end();
    encoder.copyBufferToBuffer(
      currVisBuffer,
      0,
      this._prevVisibilityBuffer!,
      0,
      drawCount * 4,
    );
    this._seedHistoryNextFrame = false;
    this._phase2Dispatches++;
    return {
      indirectBuffer: this._phase2IndirectBuffer!,
      countsBuffer: this._phase2CountsBuffer!,
      maxDraws: drawCount,
      strideInBytes: strideWords * 4,
    };
  }

  getStatistics(): TwoPhaseOcclusionStats {
    return {
      initialized: this._initialized,
      capacity: this._capacity,
      phase1Dispatches: this._phase1Dispatches,
      phase2Dispatches: this._phase2Dispatches,
      singlePhaseGates: this._singlePhaseGates,
      seedFrames: this._seedFrames,
    };
  }

  private _destroyTransientBuffers(): void {
    this._prevVisibilityBuffer?.destroy();
    this._dummyVisibilityBuffer?.destroy();
    this._flagsBuffer?.destroy();
    this._prefixBuffer?.destroy();
    this._phase1IndirectBuffer?.destroy();
    this._phase1CountsBuffer?.destroy();
    this._phase2IndirectBuffer?.destroy();
    this._phase2CountsBuffer?.destroy();

    this._prevVisibilityBuffer = null;
    this._dummyVisibilityBuffer = null;
    this._flagsBuffer = null;
    this._prefixBuffer = null;
    this._phase1IndirectBuffer = null;
    this._phase1CountsBuffer = null;
    this._phase2IndirectBuffer = null;
    this._phase2CountsBuffer = null;
  }

  destroy(): void {
    if (this._isDestroyed) {
      return;
    }
    this._destroyTransientBuffers();
    this._paramsBuffer?.destroy();
    this._paramsBuffer = null;
    this._scanner.destroy();
    this._initialized = false;
    this._isDestroyed = true;
  }
}

export default WebGPUTwoPhaseOcclusionDispatcher;
