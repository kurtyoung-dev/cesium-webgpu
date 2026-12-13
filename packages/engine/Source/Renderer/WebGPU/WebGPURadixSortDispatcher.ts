/// <reference types="@webgpu/types" />
/**
 * Stable 4-pass 8-bit (`256`-bin) GPU radix sort and Gaussian Splatting
 * preprocess dispatcher.
 *
 * Replaces O(N log^2 N) power-of-two-padded bitonic sorting and worker/CPU
 * Gaussian splat sorting with a zero-readback O(N) 4-pass GPU radix sort
 * (`RadixSortSubgroup.wgsl`) paired with on-GPU RTE frustum culling and
 * sortable depth-key generation (`GaussianSplatPreprocess.wgsl`).
 *
 * When the device exposes `"subgroups"`, `prefixSumHistogramsSubgroup`
 * accelerates the 256-bin exclusive prefix reduction via `subgroupExclusiveAdd`;
 * otherwise the portable shared-memory Hillis-Steele entry point runs.
 *
 * @private
 * @module WebGPURadixSortDispatcher
 */

import RadixSortSubgroupSource from "../../Shaders/WebGPU/Compute/RadixSortSubgroup.js";
import GaussianSplatPreprocessSource from "../../Shaders/WebGPU/Compute/GaussianSplatPreprocess.js";
import type { WebGPUComputePipelineCache } from "./WebGPUComputePipelineCache.js";
import {
  makeBindGroupLayout,
  storageBuffer,
  uniformBuffer,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";

const RADIX_TILE_SIZE = 256;
const RADIX_BINS = 256;
const RADIX_PASSES = 4; // shifts: 0, 8, 16, 24
const DYNAMIC_UBO_STRIDE = 256;
const SPLAT_PREPROCESS_UBO_BYTES = 176; // 44 floats/u32s = 176 bytes (rounded to 256)

export interface GaussianSplatGpuSortInput {
  splatBuffer: GPUBuffer;
  splatCount: number;
  layoutPacked: boolean;
  mvpRelativeToEye: ArrayLike<number>;
  modelViewRelativeToEye: ArrayLike<number>;
  encodedCameraHigh: { x: number; y: number; z: number };
  encodedCameraLow: { x: number; y: number; z: number };
  nearPlane?: number;
  frustumGuardBand?: number;
  alphaCutoff?: number;
  sortBackToFront?: boolean;
  destinationIndexBuffer?: GPUBuffer | null;
}

export interface GaussianSplatGpuSortOutput {
  sortedIndicesBuffer: GPUBuffer;
  sortedKeysBuffer: GPUBuffer;
  indirectDrawArgsBuffer: GPUBuffer;
}

export interface RadixSortStats {
  initialized: boolean;
  useSubgroups: boolean;
  useSubgroupId: boolean;
  useSubgroupSizeControl: boolean;
  useImmediates: boolean;
  capacity: number;
  sortDispatches: number;
  splatPreprocessDispatches: number;
  lastElementCount: number;
}

export interface RadixSortShaderSpecializationOptions {
  enableSubgroups: boolean;
  enableSubgroupId?: boolean;
  enableSubgroupSize32?: boolean;
  enableImmediates?: boolean;
}

const RADIX_UNIFORM_PARAMS_DECL =
  "@group(0) @binding(0) var<uniform> params: RadixPassParams;";
const RADIX_SG_SIZE_PARAM = "@builtin(subgroup_size) sgSize: u32,";
const RADIX_SG_DIV_LINES =
  "  let sgId = b / sgSize;\n  let numSubgroups = (256u + sgSize - 1u) / sgSize;";
const RADIX_SUBGROUP_ENTRY_HEADER =
  "@compute @workgroup_size(256)\nfn prefixSumHistogramsSubgroup(";

export function prepareRadixSortShader(
  wgsl: string,
  options: RadixSortShaderSpecializationOptions,
): {
  code: string;
  hasSubgroupEntry: boolean;
  hasSubgroupId: boolean;
  hasSubgroupSize32: boolean;
  hasImmediateParams: boolean;
} {
  const blockRegex =
    /(?:\/\/>>)?\/\/ __SUBGROUP_BLOCK_START__[\s\S]*?(?:\/\/>>)?\/\/ __SUBGROUP_BLOCK_END__/;
  const hasBlock = blockRegex.test(wgsl);
  const directives: string[] = [];
  let body = wgsl;
  let hasSubgroupEntry = false;
  let hasSubgroupId = false;
  let hasSubgroupSize32 = false;
  let hasImmediateParams = false;

  if (options.enableSubgroups && hasBlock) {
    directives.push("enable subgroups;");
    hasSubgroupEntry = true;
    const normalizedCrLf = body.replace(/\r\n/g, "\n");
    if (
      options.enableSubgroupId &&
      normalizedCrLf.includes(RADIX_SG_SIZE_PARAM) &&
      normalizedCrLf.includes(RADIX_SG_DIV_LINES)
    ) {
      body = normalizedCrLf
        .replace(
          RADIX_SG_SIZE_PARAM,
          "@builtin(subgroup_size) sgSize: u32,\n  @builtin(subgroup_id) sgId: u32,\n  @builtin(num_subgroups) numSubgroups: u32,",
        )
        .replace(RADIX_SG_DIV_LINES, "  _ = sgSize;");
      hasSubgroupId = true;
    }
    if (
      options.enableSubgroupSize32 &&
      body.replace(/\r\n/g, "\n").includes(RADIX_SUBGROUP_ENTRY_HEADER)
    ) {
      directives.push("enable subgroup_size_control;");
      body = body
        .replace(/\r\n/g, "\n")
        .replace(
          RADIX_SUBGROUP_ENTRY_HEADER,
          "@compute @workgroup_size(256) @subgroup_size(32)\nfn prefixSumHistogramsSubgroup(",
        );
      hasSubgroupSize32 = true;
    }
  } else {
    body = body.replace(blockRegex, "// subgroup entry stripped");
  }

  if (options.enableImmediates && body.includes(RADIX_UNIFORM_PARAMS_DECL)) {
    body = body.replace(
      RADIX_UNIFORM_PARAMS_DECL,
      "var<immediate> params: RadixPassParams;",
    );
    hasImmediateParams = true;
  }

  const prefix = directives.length > 0 ? `${directives.join("\n")}\n` : "";
  return {
    code: `${prefix}${body}`,
    hasSubgroupEntry,
    hasSubgroupId,
    hasSubgroupSize32,
    hasImmediateParams,
  };
}

function detectRadixImmediates(device: GPUDevice): boolean {
  if ((device?.limits?.maxImmediateSize ?? 0) < 16) {
    return false;
  }
  const hasWgslImm =
    typeof navigator !== "undefined" &&
    navigator.gpu?.wgslLanguageFeatures?.has?.("immediate_address_space") ===
      true;
  if (!hasWgslImm) {
    return false;
  }
  if (
    typeof GPUComputePassEncoder !== "undefined" &&
    typeof GPUComputePassEncoder.prototype?.setImmediates !== "function"
  ) {
    return false;
  }
  return true;
}

export class WebGPURadixSortDispatcher {
  private _device: GPUDevice;
  private _computeCache: WebGPUComputePipelineCache | null;
  private _useSubgroups: boolean;
  private _useSubgroupId: boolean;
  private _useSubgroupSize32: boolean;
  private _useImmediates: boolean;
  private _hasSubgroupPrefix = false;
  private _hasSubgroupId = false;
  private _hasSubgroupSize32 = false;
  private _hasImmediateParams = false;
  private _initialized = false;
  private _isDestroyed = false;

  private _radixBgl: GPUBindGroupLayout | null = null;
  private _histPipeline: GPUComputePipeline | null = null;
  private _prefixPipeline: GPUComputePipeline | null = null;
  private _scatterPipeline: GPUComputePipeline | null = null;

  private _splatBgl: GPUBindGroupLayout | null = null;
  private _splatResetPipeline: GPUComputePipeline | null = null;
  private _splatPreprocessPipeline: GPUComputePipeline | null = null;
  private _splatPadPipeline: GPUComputePipeline | null = null;

  private _radixParamsBuffer: GPUBuffer | null = null;
  private _radixParamsScratch = new Uint32Array(
    (DYNAMIC_UBO_STRIDE * RADIX_PASSES) / 4,
  );
  private _radixImmediateScratch = new Uint32Array(4);

  private _splatParamsBuffer: GPUBuffer | null = null;
  private _splatParamsScratch = new ArrayBuffer(SPLAT_PREPROCESS_UBO_BYTES);
  private _splatParamsF32: Float32Array;
  private _splatParamsU32: Uint32Array;

  private _capacity = 0;
  private _keysA: GPUBuffer | null = null;
  private _valsA: GPUBuffer | null = null;
  private _keysB: GPUBuffer | null = null;
  private _valsB: GPUBuffer | null = null;
  private _tileHistogramsBuffer: GPUBuffer | null = null;
  private _indirectDrawArgsBuffer: GPUBuffer | null = null;

  private _sortDispatches = 0;
  private _splatPreprocessDispatches = 0;
  private _lastElementCount = 0;
  private _convBuf = new ArrayBuffer(4);
  private _convF32: Float32Array;
  private _convU32: Uint32Array;

  constructor(
    device: GPUDevice,
    options: {
      computePipelineCache?: WebGPUComputePipelineCache | null;
      useImmediates?: boolean;
      useSubgroupId?: boolean;
      useSubgroupSize32?: boolean;
    } = {},
  ) {
    this._device = device;
    this._computeCache = options.computePipelineCache ?? null;
    this._useSubgroups = Boolean(
      device.features?.has?.("subgroups" as GPUFeatureName),
    );
    this._useSubgroupId =
      options.useSubgroupId ??
      (this._useSubgroups &&
        typeof navigator !== "undefined" &&
        navigator.gpu?.wgslLanguageFeatures?.has?.("subgroup_id") === true);
    const hasSubgroupSizeControl = Boolean(
      device.features?.has?.("subgroup-size-control" as GPUFeatureName),
    );
    const adapterInfo = (
      device as unknown as {
        adapterInfo?: { subgroupMinSize?: number; subgroupMaxSize?: number };
      }
    ).adapterInfo;
    const minSg = adapterInfo?.subgroupMinSize;
    const maxSg = adapterInfo?.subgroupMaxSize;
    const rangeAllows32 =
      (typeof minSg !== "number" || minSg <= 32) &&
      (typeof maxSg !== "number" || maxSg >= 32);
    this._useSubgroupSize32 =
      options.useSubgroupSize32 ??
      (this._useSubgroups && hasSubgroupSizeControl && rangeAllows32);
    this._useImmediates =
      options.useImmediates ?? detectRadixImmediates(device);
    this._splatParamsF32 = new Float32Array(this._splatParamsScratch);
    this._splatParamsU32 = new Uint32Array(this._splatParamsScratch);
    this._convF32 = new Float32Array(this._convBuf);
    this._convU32 = new Uint32Array(this._convBuf);
  }

  get device(): GPUDevice {
    return this._device;
  }

  initialize(
    radixWgsl: string = RadixSortSubgroupSource,
    splatPreprocessWgsl: string = GaussianSplatPreprocessSource,
  ): void {
    if (this._initialized || this._isDestroyed) {
      return;
    }

    const prepared = prepareRadixSortShader(radixWgsl, {
      enableSubgroups: this._useSubgroups,
      enableSubgroupId: this._useSubgroupId,
      enableSubgroupSize32: this._useSubgroupSize32,
      enableImmediates: this._useImmediates,
    });
    this._hasSubgroupPrefix = prepared.hasSubgroupEntry;
    this._hasSubgroupId = prepared.hasSubgroupId;
    this._hasSubgroupSize32 = prepared.hasSubgroupSize32;
    this._hasImmediateParams = prepared.hasImmediateParams;
    const radixModule = this._device.createShaderModule({
      label: "RadixSortSubgroup_Shader",
      code: prepared.code,
    });

    this._radixBgl = makeBindGroupLayout(
      this._device,
      "RadixSort_BGL",
      this._hasImmediateParams
        ? [
            storageBuffer(1, Stage.COMPUTE, { readOnly: true }),
            storageBuffer(2, Stage.COMPUTE, { readOnly: true }),
            storageBuffer(3, Stage.COMPUTE),
            storageBuffer(4, Stage.COMPUTE),
            storageBuffer(5, Stage.COMPUTE),
          ]
        : [
            uniformBuffer(0, Stage.COMPUTE, { hasDynamicOffset: true }),
            storageBuffer(1, Stage.COMPUTE, { readOnly: true }),
            storageBuffer(2, Stage.COMPUTE, { readOnly: true }),
            storageBuffer(3, Stage.COMPUTE),
            storageBuffer(4, Stage.COMPUTE),
            storageBuffer(5, Stage.COMPUTE),
          ],
    );
    const radixLayout = this._device.createPipelineLayout({
      label: "RadixSort_Layout",
      bindGroupLayouts: [this._radixBgl],
      ...(this._hasImmediateParams ? { immediateSize: 16 } : {}),
    });

    const makeRadixPipeline = (entryPoint: string): GPUComputePipeline => {
      if (this._computeCache) {
        return this._computeCache.getOrCreateSync({
          name: `RadixSort_${entryPoint}`,
          layout: radixLayout,
          compute: { module: radixModule, entryPoint },
        });
      }
      return this._device.createComputePipeline({
        label: `RadixSort_${entryPoint}`,
        layout: radixLayout,
        compute: { module: radixModule, entryPoint },
      });
    };

    const prefixEntry = this._hasSubgroupPrefix
      ? "prefixSumHistogramsSubgroup"
      : "prefixSumHistograms";
    this._histPipeline = makeRadixPipeline("computeTileHistograms");
    this._prefixPipeline = makeRadixPipeline(prefixEntry);
    this._scatterPipeline = makeRadixPipeline("scatterRadixPass");

    const splatModule = this._device.createShaderModule({
      label: "GaussianSplatPreprocess_Shader",
      code: splatPreprocessWgsl,
    });
    this._splatBgl = makeBindGroupLayout(this._device, "SplatPreprocess_BGL", [
      uniformBuffer(0, Stage.COMPUTE),
      storageBuffer(1, Stage.COMPUTE, { readOnly: true }),
      storageBuffer(2, Stage.COMPUTE),
      storageBuffer(3, Stage.COMPUTE),
      storageBuffer(4, Stage.COMPUTE),
    ]);
    const splatLayout = this._device.createPipelineLayout({
      label: "SplatPreprocess_Layout",
      bindGroupLayouts: [this._splatBgl],
    });

    const makeSplatPipeline = (entryPoint: string): GPUComputePipeline => {
      if (this._computeCache) {
        return this._computeCache.getOrCreateSync({
          name: `SplatPreprocess_${entryPoint}`,
          layout: splatLayout,
          compute: { module: splatModule, entryPoint },
        });
      }
      return this._device.createComputePipeline({
        label: `SplatPreprocess_${entryPoint}`,
        layout: splatLayout,
        compute: { module: splatModule, entryPoint },
      });
    };

    this._splatResetPipeline = makeSplatPipeline("resetSplatPreprocess");
    this._splatPreprocessPipeline = makeSplatPipeline(
      "preprocessGaussianSplats",
    );
    this._splatPadPipeline = makeSplatPipeline("padInactiveSplatSlots");

    this._radixParamsBuffer = this._hasImmediateParams
      ? null
      : this._device.createBuffer({
          label: "RadixSort_PassParams",
          size: DYNAMIC_UBO_STRIDE * RADIX_PASSES,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
    this._splatParamsBuffer = this._device.createBuffer({
      label: "SplatPreprocess_Params",
      size: 256,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._indirectDrawArgsBuffer = this._device.createBuffer({
      label: "SplatPreprocess_IndirectArgs",
      size: 16,
      usage:
        GPUBufferUsage.INDIRECT |
        GPUBufferUsage.STORAGE |
        GPUBufferUsage.COPY_SRC |
        GPUBufferUsage.COPY_DST,
    });

    this._initialized = true;
  }

  ensureCapacity(elementCount: number): void {
    if (elementCount <= this._capacity && this._keysA) {
      return;
    }
    let nextCap = Math.max(256, this._capacity);
    while (nextCap < elementCount) {
      nextCap *= 2;
    }
    this._destroySortBuffers();
    this._capacity = nextCap;

    const bytes = nextCap * 4;
    const maxTiles = Math.ceil(nextCap / RADIX_TILE_SIZE);
    const histBytes = Math.max(16, maxTiles * RADIX_BINS * 4);
    const usage =
      GPUBufferUsage.STORAGE |
      GPUBufferUsage.COPY_DST |
      GPUBufferUsage.COPY_SRC;

    this._keysA = this._device.createBuffer({
      label: "RadixSort_KeysA",
      size: bytes,
      usage,
    });
    this._valsA = this._device.createBuffer({
      label: "RadixSort_ValsA",
      size: bytes,
      usage,
    });
    this._keysB = this._device.createBuffer({
      label: "RadixSort_KeysB",
      size: bytes,
      usage,
    });
    this._valsB = this._device.createBuffer({
      label: "RadixSort_ValsB",
      size: bytes,
      usage,
    });
    this._tileHistogramsBuffer = this._device.createBuffer({
      label: "RadixSort_TileHistograms",
      size: histBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
  }

  /**
   * Sort `elementCount` `(u32 key, u32 payload)` pairs in-place inside the
   * dispatcher's internal buffers (uploaded from CPU arrays). Primarily used
   * by unit/benchmark callers and point-cloud / command-key sorting.
   */
  sortCpuArraysOnGpu(
    encoder: GPUCommandEncoder,
    keys: Uint32Array,
    values: Uint32Array,
    elementCount: number,
  ): { sortedKeysBuffer: GPUBuffer; sortedValuesBuffer: GPUBuffer } | null {
    if (!this._initialized) {
      this.initialize();
    }
    if (this._isDestroyed || elementCount <= 0) {
      return null;
    }
    this.ensureCapacity(elementCount);
    const byteLen = elementCount * 4;
    this._device.queue.writeBuffer(
      this._keysA!,
      0,
      keys.buffer,
      keys.byteOffset,
      byteLen,
    );
    this._device.queue.writeBuffer(
      this._valsA!,
      0,
      values.buffer,
      values.byteOffset,
      byteLen,
    );
    this._encodeFourPassRadixSort(encoder, elementCount);
    return {
      sortedKeysBuffer: this._keysA!,
      sortedValuesBuffer: this._valsA!,
    };
  }

  /**
   * Sort `elementCount` `(key, payload)` pairs already resident in GPU buffers,
   * copying the final sorted result into `destinationValuesBuffer` when supplied.
   */
  sortGpuBuffers(
    encoder: GPUCommandEncoder,
    sourceKeysBuffer: GPUBuffer,
    sourceValuesBuffer: GPUBuffer,
    elementCount: number,
    destinationValuesBuffer?: GPUBuffer | null,
  ): { sortedKeysBuffer: GPUBuffer; sortedValuesBuffer: GPUBuffer } | null {
    if (!this._initialized) {
      this.initialize();
    }
    if (this._isDestroyed || elementCount <= 0) {
      return null;
    }
    this.ensureCapacity(elementCount);
    const byteLen = elementCount * 4;
    if (sourceKeysBuffer !== this._keysA) {
      encoder.copyBufferToBuffer(sourceKeysBuffer, 0, this._keysA!, 0, byteLen);
    }
    if (sourceValuesBuffer !== this._valsA) {
      encoder.copyBufferToBuffer(
        sourceValuesBuffer,
        0,
        this._valsA!,
        0,
        byteLen,
      );
    }
    this._encodeFourPassRadixSort(encoder, elementCount);
    if (destinationValuesBuffer && destinationValuesBuffer !== this._valsA) {
      encoder.copyBufferToBuffer(
        this._valsA!,
        0,
        destinationValuesBuffer,
        0,
        byteLen,
      );
    }
    return {
      sortedKeysBuffer: this._keysA!,
      sortedValuesBuffer: destinationValuesBuffer ?? this._valsA!,
    };
  }

  private _encodeFourPassRadixSort(
    encoder: GPUCommandEncoder,
    elementCount: number,
  ): void {
    const numTiles = Math.ceil(elementCount / RADIX_TILE_SIZE);
    const useImm = this._hasImmediateParams;

    if (!useImm) {
      for (let p = 0; p < RADIX_PASSES; p++) {
        const wordBase = (p * DYNAMIC_UBO_STRIDE) / 4;
        this._radixParamsScratch[wordBase + 0] = elementCount >>> 0;
        this._radixParamsScratch[wordBase + 1] = numTiles >>> 0;
        this._radixParamsScratch[wordBase + 2] = (p * 8) >>> 0;
        this._radixParamsScratch[wordBase + 3] = 0;
      }
      this._device.queue.writeBuffer(
        this._radixParamsBuffer!,
        0,
        this._radixParamsScratch.buffer,
        0,
        DYNAMIC_UBO_STRIDE * RADIX_PASSES,
      );
    }

    const bgEven = this._device.createBindGroup({
      label: "RadixSort_BG_AtoB",
      layout: this._radixBgl!,
      entries: useImm
        ? [
            { binding: 1, resource: { buffer: this._keysA! } },
            { binding: 2, resource: { buffer: this._valsA! } },
            { binding: 3, resource: { buffer: this._keysB! } },
            { binding: 4, resource: { buffer: this._valsB! } },
            { binding: 5, resource: { buffer: this._tileHistogramsBuffer! } },
          ]
        : [
            {
              binding: 0,
              resource: {
                buffer: this._radixParamsBuffer!,
                offset: 0,
                size: 16,
              },
            },
            { binding: 1, resource: { buffer: this._keysA! } },
            { binding: 2, resource: { buffer: this._valsA! } },
            { binding: 3, resource: { buffer: this._keysB! } },
            { binding: 4, resource: { buffer: this._valsB! } },
            { binding: 5, resource: { buffer: this._tileHistogramsBuffer! } },
          ],
    });
    const bgOdd = this._device.createBindGroup({
      label: "RadixSort_BG_BtoA",
      layout: this._radixBgl!,
      entries: useImm
        ? [
            { binding: 1, resource: { buffer: this._keysB! } },
            { binding: 2, resource: { buffer: this._valsB! } },
            { binding: 3, resource: { buffer: this._keysA! } },
            { binding: 4, resource: { buffer: this._valsA! } },
            { binding: 5, resource: { buffer: this._tileHistogramsBuffer! } },
          ]
        : [
            {
              binding: 0,
              resource: {
                buffer: this._radixParamsBuffer!,
                offset: 0,
                size: 16,
              },
            },
            { binding: 1, resource: { buffer: this._keysB! } },
            { binding: 2, resource: { buffer: this._valsB! } },
            { binding: 3, resource: { buffer: this._keysA! } },
            { binding: 4, resource: { buffer: this._valsA! } },
            { binding: 5, resource: { buffer: this._tileHistogramsBuffer! } },
          ],
    });

    // 4 passes (0->B, 8->A, 16->B, 24->A) leave final sorted output in (_keysA, _valsA).
    for (let p = 0; p < RADIX_PASSES; p++) {
      const bg = (p & 1) === 0 ? bgEven : bgOdd;
      const pass = encoder.beginComputePass({
        label: `RadixSort_Pass${p}_Shift${p * 8}`,
      });
      if (useImm) {
        this._radixImmediateScratch[0] = elementCount >>> 0;
        this._radixImmediateScratch[1] = numTiles >>> 0;
        this._radixImmediateScratch[2] = (p * 8) >>> 0;
        this._radixImmediateScratch[3] = 0;
        if (typeof pass.setImmediates === "function") {
          pass.setImmediates(0, this._radixImmediateScratch, 0, 4);
        }
        pass.setBindGroup(0, bg);
        pass.setPipeline(this._histPipeline!);
        pass.dispatchWorkgroups(numTiles, 1, 1);

        pass.setPipeline(this._prefixPipeline!);
        pass.dispatchWorkgroups(1, 1, 1);

        pass.setPipeline(this._scatterPipeline!);
        pass.dispatchWorkgroups(numTiles, 1, 1);
      } else {
        const dynOffset = p * DYNAMIC_UBO_STRIDE;
        pass.setPipeline(this._histPipeline!);
        pass.setBindGroup(0, bg, [dynOffset]);
        pass.dispatchWorkgroups(numTiles, 1, 1);

        pass.setPipeline(this._prefixPipeline!);
        pass.setBindGroup(0, bg, [dynOffset]);
        pass.dispatchWorkgroups(1, 1, 1);

        pass.setPipeline(this._scatterPipeline!);
        pass.setBindGroup(0, bg, [dynOffset]);
        pass.dispatchWorkgroups(numTiles, 1, 1);
      }
      pass.end();
    }

    this._sortDispatches++;
    this._lastElementCount = elementCount;
  }

  /**
   * Zero-readback GPU Gaussian Splatting preprocess + 4-pass subgroup radix sort.
   * Evaluates RTE frustum culling, emits `[6, visibleCount, 0, 0]` indirect draw
   * arguments, sorts surviving splats back-to-front in 4 radix passes, and
   * optionally copies the sorted permutation directly into `destinationIndexBuffer`.
   */
  preprocessAndSortGaussianSplats(
    encoder: GPUCommandEncoder,
    input: GaussianSplatGpuSortInput,
  ): GaussianSplatGpuSortOutput | null {
    if (!this._initialized) {
      this.initialize();
    }
    if (this._isDestroyed || input.splatCount <= 0) {
      return null;
    }
    this.ensureCapacity(input.splatCount);

    const f = this._splatParamsF32;
    const u = this._splatParamsU32;
    for (let i = 0; i < 16; i++) {
      f[i] = input.mvpRelativeToEye[i];
      f[16 + i] = input.modelViewRelativeToEye[i];
    }
    f[32] = input.encodedCameraHigh.x;
    f[33] = input.encodedCameraHigh.y;
    f[34] = input.encodedCameraHigh.z;
    f[35] = input.nearPlane ?? 0.1;
    f[36] = input.encodedCameraLow.x;
    f[37] = input.encodedCameraLow.y;
    f[38] = input.encodedCameraLow.z;
    f[39] = input.frustumGuardBand ?? 1.3;
    u[40] = input.splatCount >>> 0;
    u[41] = input.layoutPacked ? 1 : 0;
    this._convF32[0] = input.alphaCutoff ?? 1.0 / 255.0;
    u[42] = this._convU32[0];
    u[43] = input.sortBackToFront === false ? 0 : 1;

    this._device.queue.writeBuffer(
      this._splatParamsBuffer!,
      0,
      this._splatParamsScratch,
    );

    const splatBg = this._device.createBindGroup({
      label: "SplatPreprocess_BG",
      layout: this._splatBgl!,
      entries: [
        { binding: 0, resource: { buffer: this._splatParamsBuffer! } },
        { binding: 1, resource: { buffer: input.splatBuffer } },
        { binding: 2, resource: { buffer: this._keysA! } },
        { binding: 3, resource: { buffer: this._valsA! } },
        { binding: 4, resource: { buffer: this._indirectDrawArgsBuffer! } },
      ],
    });

    const workgroups = Math.ceil(input.splatCount / RADIX_TILE_SIZE);
    const prepPass = encoder.beginComputePass({
      label: "GaussianSplat_Preprocess",
    });
    prepPass.setPipeline(this._splatResetPipeline!);
    prepPass.setBindGroup(0, splatBg);
    prepPass.dispatchWorkgroups(1, 1, 1);

    prepPass.setPipeline(this._splatPreprocessPipeline!);
    prepPass.setBindGroup(0, splatBg);
    prepPass.dispatchWorkgroups(workgroups, 1, 1);

    prepPass.setPipeline(this._splatPadPipeline!);
    prepPass.setBindGroup(0, splatBg);
    prepPass.dispatchWorkgroups(workgroups, 1, 1);
    prepPass.end();

    this._splatPreprocessDispatches++;
    this._encodeFourPassRadixSort(encoder, input.splatCount);

    const dst = input.destinationIndexBuffer;
    if (dst && dst !== this._valsA) {
      encoder.copyBufferToBuffer(this._valsA!, 0, dst, 0, input.splatCount * 4);
    }

    return {
      sortedIndicesBuffer: dst ?? this._valsA!,
      sortedKeysBuffer: this._keysA!,
      indirectDrawArgsBuffer: this._indirectDrawArgsBuffer!,
    };
  }

  getStatistics(): RadixSortStats {
    return {
      initialized: this._initialized,
      useSubgroups: this._hasSubgroupPrefix,
      useSubgroupId: this._hasSubgroupId,
      useSubgroupSizeControl: this._hasSubgroupSize32,
      useImmediates: this._hasImmediateParams,
      capacity: this._capacity,
      sortDispatches: this._sortDispatches,
      splatPreprocessDispatches: this._splatPreprocessDispatches,
      lastElementCount: this._lastElementCount,
    };
  }

  private _destroySortBuffers(): void {
    this._keysA?.destroy();
    this._valsA?.destroy();
    this._keysB?.destroy();
    this._valsB?.destroy();
    this._tileHistogramsBuffer?.destroy();
    this._keysA = null;
    this._valsA = null;
    this._keysB = null;
    this._valsB = null;
    this._tileHistogramsBuffer = null;
  }

  destroy(): void {
    if (this._isDestroyed) {
      return;
    }
    this._destroySortBuffers();
    this._radixParamsBuffer?.destroy();
    this._splatParamsBuffer?.destroy();
    this._indirectDrawArgsBuffer?.destroy();
    this._radixParamsBuffer = null;
    this._splatParamsBuffer = null;
    this._indirectDrawArgsBuffer = null;
    this._initialized = false;
    this._isDestroyed = true;
  }
}

export default WebGPURadixSortDispatcher;
