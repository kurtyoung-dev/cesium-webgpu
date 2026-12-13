/// <reference types="@webgpu/types" />
/**
 * GPU resource allocation and mip-dimension helpers for {@link WebGPUHiZOcclusionDispatcher}.
 *
 * Extracted so `WebGPUHiZOcclusionDispatcher.ts` stays focused on per-frame
 * pyramid construction, RTE occlusion dispatch, and zero-readback GPU visibility
 * publication.
 *
 * @private
 * @module WebGPUHiZOcclusionResources
 */

import { isDeviceReverseZ } from "./WebGPUDepthConfig.js";
import type { WebGPUComputePipelineCache } from "./WebGPUComputePipelineCache.js";
import {
  makeBindGroupLayout,
  sampler,
  storageBuffer,
  storageTexture,
  texture,
  uniformBuffer,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";

export const HI_Z_PARAMS_BYTES = 32; // 8 × u32
export const OCCLUSION_PARAMS_BYTES = 96; // mat4 (64) + 4 floats + 4 u32 = 96
const HI_Z_UNIFORM_PARAMS_DECL =
  "@group(0) @binding(2) var<uniform> params: HiZParams;";

export function supportsHiZImmediateParams(device: GPUDevice): boolean {
  const maxImm = device?.limits?.maxImmediateSize ?? 0;
  if (maxImm < HI_Z_PARAMS_BYTES) {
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

export function specializeHiZImmediateSource(
  code: string,
  useImmediates: boolean,
): { code: string; hasImmediateParams: boolean } {
  if (
    !useImmediates ||
    typeof code !== "string" ||
    !code.includes(HI_Z_UNIFORM_PARAMS_DECL)
  ) {
    return { code, hasImmediateParams: false };
  }
  const rewritten = code.replace(
    HI_Z_UNIFORM_PARAMS_DECL,
    "var<immediate> params: HiZParams;",
  );
  return {
    code: rewritten,
    hasImmediateParams: true,
  };
}

/** Per-mip resources for the HiZ pyramid build. */
export interface HiZMipLevel {
  bindGroup: GPUBindGroup | null;
  outputView: GPUTextureView;
  cachedSelfInputView?: GPUTextureView | null;
  cachedInputView?: GPUTextureView | null;
  cachedLayout?: GPUBindGroupLayout | null;
  paramsBuffer: GPUBuffer | null;
  width: number;
  height: number;
}

export interface HiZOcclusionResources {
  boundDepthTextureView: GPUTextureView | null;
  hiZTexture: GPUTexture;
  hiZSampleView: GPUTextureView;
  mipLevels: HiZMipLevel[];
  useImmediates: boolean;
  depthMip0View: GPUTextureView | null;
  hiZPipeline: GPUComputePipeline;
  hiZFromDepthPipeline: GPUComputePipeline | null;
  occlusionPipeline: GPUComputePipeline;
  hiZBindGroupLayout: GPUBindGroupLayout;
  hiZFromDepthBindGroupLayout: GPUBindGroupLayout | null;
  occlusionBindGroupLayout: GPUBindGroupLayout;
  hiZSampler: GPUSampler;
  sphereCenterXBuffer: GPUBuffer;
  sphereCenterYBuffer: GPUBuffer;
  sphereCenterZBuffer: GPUBuffer;
  sphereRadiusBuffer: GPUBuffer;
  occlusionParamsBuffer: GPUBuffer;
  visibilityBuffer: GPUBuffer;
  stagingBuffers: GPUBuffer[];
  occlusionBindGroup: GPUBindGroup;
  inputWidth: number;
  inputHeight: number;
  totalMipLevels: number;
  pyramidMips: number;
  maxCommands: number;
}

export interface HiZShaderConfig {
  hiZShaderModule: GPUShaderModule;
  hiZFromDepthShaderModule: GPUShaderModule | null;
  occlusionShaderModule: GPUShaderModule;
  hiZSubgroupEntry: boolean;
  hiZFromDepthSubgroupEntry: boolean;
  hiZUseImmediates?: boolean;
  hiZFromDepthUseImmediates?: boolean;
  hiZHasReverseZOverride: boolean;
  hiZFromDepthHasReverseZOverride: boolean;
  occlusionHasReverseZOverride: boolean;
  computePipelineCache: WebGPUComputePipelineCache | null;
}

/**
 * Halve a mip dimension with a floor of 1 texel.
 */
export function halveDim(n: number): number {
  return Math.max(1, n >> 1);
}

/**
 * Compute the total mip count that a `width × height` input pyramid
 * reduces to before it bottoms out at a 1×1 texel.
 */
export function computeMipLevels(
  width: number,
  height: number,
  maxLevels: number,
): number {
  let w = width;
  let h = height;
  let count = 1;
  while ((w > 1 || h > 1) && count < maxLevels) {
    w = halveDim(w);
    h = halveDim(h);
    count++;
  }
  return count;
}

/**
 * Allocate the Hi-Z mipmap pyramid texture, bind group layouts, compute
 * pipelines, SOA bounding-sphere buffers, visibility SSBO, and readback ring.
 */
export function allocateHiZOcclusionResources(
  device: GPUDevice,
  inputWidth: number,
  inputHeight: number,
  maxCommands: number,
  maxMipLevels: number,
  cfg: HiZShaderConfig,
): HiZOcclusionResources {
  const totalMipLevels = computeMipLevels(
    inputWidth,
    inputHeight,
    maxMipLevels,
  );

  const pyramidWidth = halveDim(inputWidth);
  const pyramidHeight = halveDim(inputHeight);
  const pyramidMips = Math.max(1, totalMipLevels - 1);

  const hiZTexture = device.createTexture({
    label: "HiZ_Pyramid",
    size: {
      width: pyramidWidth,
      height: pyramidHeight,
      depthOrArrayLayers: 1,
    },
    format: "r32float",
    usage:
      GPUTextureUsage.STORAGE_BINDING |
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.COPY_SRC,
    mipLevelCount: pyramidMips,
  });

  const hiZSampleView = hiZTexture.createView({
    label: "HiZ_Pyramid_SampleView",
    dimension: "2d",
    baseMipLevel: 0,
    mipLevelCount: pyramidMips,
  });

  const hiZSampler = device.createSampler({
    label: "HiZ_Sampler",
    magFilter: "nearest",
    minFilter: "nearest",
    mipmapFilter: "nearest",
  });

  const useImmediates = Boolean(
    cfg.hiZUseImmediates &&
    (!cfg.hiZFromDepthShaderModule || cfg.hiZFromDepthUseImmediates),
  );

  const hiZBindGroupLayout = makeBindGroupLayout(
    device,
    "HiZ_BGL",
    useImmediates
      ? [
          texture(0, Stage.COMPUTE, { sampleType: "unfilterable-float" }),
          storageTexture(1, Stage.COMPUTE, "r32float"),
        ]
      : [
          texture(0, Stage.COMPUTE, { sampleType: "unfilterable-float" }),
          storageTexture(1, Stage.COMPUTE, "r32float"),
          uniformBuffer(2, Stage.COMPUTE),
        ],
  );

  const computeCache = cfg.computePipelineCache;
  const revZ = isDeviceReverseZ(device);
  const hiZEntryPoint = cfg.hiZSubgroupEntry
    ? "computeMainSubgroups"
    : "computeMain";
  const hiZConstants = cfg.hiZHasReverseZOverride
    ? { OVR_REVERSE_Z: revZ ? 1 : 0 }
    : undefined;
  const hiZLayout = device.createPipelineLayout({
    bindGroupLayouts: [hiZBindGroupLayout],
    ...(useImmediates ? { immediateSize: HI_Z_PARAMS_BYTES } : {}),
  });
  const hiZPipeline = computeCache
    ? computeCache.getOrCreateSync({
        name: `HiZ_Pipeline_${hiZEntryPoint}_rz${revZ ? 1 : 0}_imm${useImmediates ? 1 : 0}`,
        layout: hiZLayout,
        compute: {
          module: cfg.hiZShaderModule,
          entryPoint: hiZEntryPoint,
          constants: hiZConstants,
        },
      })
    : device.createComputePipeline({
        label: "HiZ_Pipeline",
        layout: hiZLayout,
        compute: {
          module: cfg.hiZShaderModule,
          entryPoint: hiZEntryPoint,
          constants: hiZConstants,
        },
      });

  let hiZFromDepthBindGroupLayout: GPUBindGroupLayout | null = null;
  let hiZFromDepthPipeline: GPUComputePipeline | null = null;
  if (cfg.hiZFromDepthShaderModule) {
    const fromDepthEntry = cfg.hiZFromDepthSubgroupEntry
      ? "computeMainSubgroups"
      : "computeMain";
    const fromDepthConstants = cfg.hiZFromDepthHasReverseZOverride
      ? { OVR_REVERSE_Z: revZ ? 1 : 0 }
      : undefined;
    hiZFromDepthBindGroupLayout = makeBindGroupLayout(
      device,
      "HiZ_FromDepth_BGL",
      useImmediates
        ? [
            texture(0, Stage.COMPUTE, { sampleType: "depth" }),
            storageTexture(1, Stage.COMPUTE, "r32float"),
          ]
        : [
            texture(0, Stage.COMPUTE, { sampleType: "depth" }),
            storageTexture(1, Stage.COMPUTE, "r32float"),
            uniformBuffer(2, Stage.COMPUTE),
          ],
    );
    const hiZFromDepthLayout = device.createPipelineLayout({
      bindGroupLayouts: [hiZFromDepthBindGroupLayout],
      ...(useImmediates ? { immediateSize: HI_Z_PARAMS_BYTES } : {}),
    });
    hiZFromDepthPipeline = computeCache
      ? computeCache.getOrCreateSync({
          name: `HiZ_FromDepth_Pipeline_${fromDepthEntry}_rz${revZ ? 1 : 0}_imm${useImmediates ? 1 : 0}`,
          layout: hiZFromDepthLayout,
          compute: {
            module: cfg.hiZFromDepthShaderModule,
            entryPoint: fromDepthEntry,
            constants: fromDepthConstants,
          },
        })
      : device.createComputePipeline({
          label: "HiZ_FromDepth_Pipeline",
          layout: hiZFromDepthLayout,
          compute: {
            module: cfg.hiZFromDepthShaderModule,
            entryPoint: fromDepthEntry,
            constants: fromDepthConstants,
          },
        });
  }

  const mipLevels: HiZMipLevel[] = [];
  for (let m = 0; m < pyramidMips; m++) {
    const outputWidth = Math.max(1, pyramidWidth >> m);
    const outputHeight = Math.max(1, pyramidHeight >> m);
    const outputView = hiZTexture.createView({
      label: `HiZ_Pyramid_Mip${m}_Out`,
      dimension: "2d",
      baseMipLevel: m,
      mipLevelCount: 1,
    });
    const paramsBuffer = useImmediates
      ? null
      : device.createBuffer({
          label: `HiZ_Params_Mip${m}`,
          size: HI_Z_PARAMS_BYTES,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
    mipLevels.push({
      bindGroup: null,
      outputView,
      paramsBuffer,
      width: outputWidth,
      height: outputHeight,
    });
  }

  const occlusionBindGroupLayout = makeBindGroupLayout(
    device,
    "Occlusion_BGL",
    [
      uniformBuffer(0, Stage.COMPUTE),
      texture(1, Stage.COMPUTE, { sampleType: "unfilterable-float" }),
      sampler(2, Stage.COMPUTE, "non-filtering"),
      storageBuffer(3, Stage.COMPUTE, { readOnly: true }),
      storageBuffer(4, Stage.COMPUTE, { readOnly: true }),
      storageBuffer(5, Stage.COMPUTE, { readOnly: true }),
      storageBuffer(6, Stage.COMPUTE, { readOnly: true }),
      storageBuffer(7, Stage.COMPUTE),
    ],
  );

  const occlusionLayout = device.createPipelineLayout({
    bindGroupLayouts: [occlusionBindGroupLayout],
  });
  const occlusionConstants = cfg.occlusionHasReverseZOverride
    ? { OVR_REVERSE_Z: revZ ? 1 : 0 }
    : undefined;
  const occlusionPipeline = computeCache
    ? computeCache.getOrCreateSync({
        name: `Occlusion_Pipeline_rz${revZ ? 1 : 0}`,
        layout: occlusionLayout,
        compute: {
          module: cfg.occlusionShaderModule,
          entryPoint: "computeMain",
          constants: occlusionConstants,
        },
      })
    : device.createComputePipeline({
        label: "Occlusion_Pipeline",
        layout: occlusionLayout,
        compute: {
          module: cfg.occlusionShaderModule,
          entryPoint: "computeMain",
          constants: occlusionConstants,
        },
      });

  const sphereBufferBytes = maxCommands * 4;
  const makeSphereBuffer = (label: string) =>
    device.createBuffer({
      label,
      size: sphereBufferBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
  const sphereCenterXBuffer = makeSphereBuffer("Occlusion_SphereCenterX");
  const sphereCenterYBuffer = makeSphereBuffer("Occlusion_SphereCenterY");
  const sphereCenterZBuffer = makeSphereBuffer("Occlusion_SphereCenterZ");
  const sphereRadiusBuffer = makeSphereBuffer("Occlusion_SphereRadius");

  const occlusionParamsBuffer = device.createBuffer({
    label: "Occlusion_Params",
    size: OCCLUSION_PARAMS_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  const visibilityBuffer = device.createBuffer({
    label: "Occlusion_Visibility",
    size: maxCommands * 4,
    usage:
      GPUBufferUsage.STORAGE |
      GPUBufferUsage.COPY_SRC |
      GPUBufferUsage.COPY_DST,
  });
  const stagingBuffers = [
    device.createBuffer({
      label: "Occlusion_VisibilityStaging0",
      size: maxCommands * 4,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    }),
    device.createBuffer({
      label: "Occlusion_VisibilityStaging1",
      size: maxCommands * 4,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    }),
  ];

  const occlusionBindGroup = device.createBindGroup({
    label: "Occlusion_BG",
    layout: occlusionBindGroupLayout,
    entries: [
      { binding: 0, resource: { buffer: occlusionParamsBuffer } },
      { binding: 1, resource: hiZSampleView },
      { binding: 2, resource: hiZSampler },
      { binding: 3, resource: { buffer: sphereCenterXBuffer } },
      { binding: 4, resource: { buffer: sphereCenterYBuffer } },
      { binding: 5, resource: { buffer: sphereCenterZBuffer } },
      { binding: 6, resource: { buffer: sphereRadiusBuffer } },
      { binding: 7, resource: { buffer: visibilityBuffer } },
    ],
  });

  return {
    boundDepthTextureView: null,
    depthMip0View: null,
    hiZTexture,
    hiZSampleView,
    mipLevels,
    useImmediates,
    hiZPipeline,
    hiZFromDepthPipeline,
    occlusionPipeline,
    hiZBindGroupLayout,
    hiZFromDepthBindGroupLayout,
    occlusionBindGroupLayout,
    hiZSampler,
    sphereCenterXBuffer,
    sphereCenterYBuffer,
    sphereCenterZBuffer,
    sphereRadiusBuffer,
    occlusionParamsBuffer,
    visibilityBuffer,
    stagingBuffers,
    occlusionBindGroup,
    inputWidth,
    inputHeight,
    totalMipLevels,
    pyramidMips,
    maxCommands,
  };
}

/**
 * Reuse cached mip bind group and input view for `m` when unchanged.
 */
export function resolveHiZMipBindGroup(
  device: GPUDevice,
  r: HiZOcclusionResources,
  mip: HiZMipLevel,
  m: number,
  inputView: GPUTextureView,
  layout: GPUBindGroupLayout,
): GPUBindGroup {
  let bg = mip.bindGroup;
  if (!bg || mip.cachedInputView !== inputView || mip.cachedLayout !== layout) {
    bg = device.createBindGroup({
      label: `HiZ_BG_Mip${m}`,
      layout,
      entries: r.useImmediates
        ? [
            { binding: 0, resource: inputView },
            { binding: 1, resource: mip.outputView },
          ]
        : [
            { binding: 0, resource: inputView },
            { binding: 1, resource: mip.outputView },
            { binding: 2, resource: { buffer: mip.paramsBuffer! } },
          ],
    });
    mip.bindGroup = bg;
    mip.cachedInputView = inputView;
    mip.cachedLayout = layout;
  }
  return bg;
}
