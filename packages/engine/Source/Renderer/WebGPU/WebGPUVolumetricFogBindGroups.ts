/**
 * Volumetric-fog types, buffer constants, module caches, and 2-slot bind-group
 * resolution caches extracted from `WebGPUVolumetricFogRenderer.ts` to keep
 * every WebGPU module under 1,000 lines.
 *
 * @module WebGPUVolumetricFogBindGroups
 */

/// <reference types="@webgpu/types" />

import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";
import type { WebGPURenderPipelineDescriptor } from "./WebGPURenderPipelineCache.js";

const _volumetricFogShaderModuleCaches = new WeakMap<
  GPUDevice,
  WebGPUShaderModuleCache
>();

export function getVolumetricFogShaderModuleCache(
  device: GPUDevice,
): WebGPUShaderModuleCache {
  let cache = _volumetricFogShaderModuleCaches.get(device);
  if (!cache) {
    cache = new WebGPUShaderModuleCache(device);
    _volumetricFogShaderModuleCaches.set(device, cache);
  }
  return cache;
}

export interface GroundFogDiagnostics {
  active: boolean;
  intensity: number;
  bandHeight: number;
  peakDensity: number;
  referenceAltitude: number;
  terrainHeight: number;
  cameraAltitude: number;
  ambientStrength: number;
  albedo: { r: number; g: number; b: number };
  anisotropy: number;
  surfaceRelativeAltitude: boolean;
  baseSurfaceAltitude: number;
}

export const QUALITY_RESOLUTIONS = {
  low: { width: 80, height: 45, depth: 64 },
  balanced: { width: 128, height: 72, depth: 96 },
  medium: { width: 160, height: 90, depth: 128 },
  high: { width: 240, height: 135, depth: 192 },
} as const;

export type QualityKey = keyof typeof QUALITY_RESOLUTIONS;

export const VOLUMETRIC_FOG_PARAMS_FLOATS = 128;
export const VOLUMETRIC_FOG_PARAMS_BYTES = VOLUMETRIC_FOG_PARAMS_FLOATS * 4;

export const COMPOSITE_UNIFORMS_FLOATS = 28;
export const COMPOSITE_UNIFORMS_BYTES = COMPOSITE_UNIFORMS_FLOATS * 4;

export const FOG_TEMPORAL_UNIFORMS_FLOATS = 48;
export const FOG_TEMPORAL_UNIFORMS_BYTES = FOG_TEMPORAL_UNIFORMS_FLOATS * 4;

export const FOG_TEMPORAL_BLEND_ALPHA = 0.05;

export interface FogCompositeBindGroupEntry {
  layout: GPUBindGroupLayout;
  uniformBuffer: GPUBuffer;
  sampler: GPUSampler;
  colorView: GPUTextureView;
  depthView: GPUTextureView;
  outputFormat: GPUTextureFormat;
  fogSourceView: GPUTextureView;
  cloudColor: GPUTextureView;
  cloudRange: GPUTextureView;
  bindGroup: GPUBindGroup;
}

export interface FogTemporalResolveBindGroupEntry {
  layout: GPUBindGroupLayout;
  uniformBuffer: GPUBuffer;
  currentView: GPUTextureView;
  readView: GPUTextureView;
  sampler: GPUSampler;
  writeView: GPUTextureView;
  bindGroup: GPUBindGroup;
}

export interface VolumetricFogResources {
  resolutionKey: QualityKey;
  width: number;
  height: number;
  depth: number;
  densityTexture: GPUTexture;
  densityView: GPUTextureView;
  scatteringTexture: GPUTexture;
  scatteringView: GPUTextureView;
  integratedTexture: GPUTexture;
  integratedView: GPUTextureView;
  integratedSampleView: GPUTextureView;
  computeShaderModule: GPUShaderModule;
  densityBindGroupLayout: GPUBindGroupLayout;
  densityPipeline: GPUComputePipeline;
  densityBindGroup: GPUBindGroup;
  scatteringBindGroupLayout: GPUBindGroupLayout;
  scatteringPipeline: GPUComputePipeline;
  scatteringBindGroup: GPUBindGroup;
  scatteringBoundShadowView: GPUTextureView | null;
  integrateBindGroupLayout: GPUBindGroupLayout;
  integratePipeline: GPUComputePipeline;
  integrateBindGroup: GPUBindGroup | null;
  integrateBoundSkyView: GPUTextureView | null;
  temporalHistoryAllocated: boolean;
  temporalHistoryTexture: [GPUTexture | null, GPUTexture | null];
  temporalHistoryStorageView: [GPUTextureView | null, GPUTextureView | null];
  temporalHistorySampleView: [GPUTextureView | null, GPUTextureView | null];
  temporalRead: number;
  temporalFirstFrame: boolean;
  temporalPlaceholderTexture: GPUTexture;
  temporalPlaceholderStorageView: GPUTextureView;
  temporalPlaceholderSampleView: GPUTextureView;
  temporalResolveBindGroupLayout: GPUBindGroupLayout;
  temporalResolvePipeline: GPUComputePipeline;
  temporalUniformBuffer: GPUBuffer;
  temporalUniformData: Float32Array;
  temporalSampler: GPUSampler;
  temporalResolveBindGroups: [
    FogTemporalResolveBindGroupEntry | null,
    FogTemporalResolveBindGroupEntry | null,
  ];
  temporalResolveBindGroupNextSlot: number;
  shadowPlaceholderTexture: GPUTexture;
  shadowPlaceholderView: GPUTextureView;
  shadowComparisonSampler: GPUSampler;
  iblTransmittancePlaceholderTexture: GPUTexture;
  iblTransmittancePlaceholderView: GPUTextureView;
  iblLutSampler: GPUSampler;
  iblShPlaceholderBuffer: GPUBuffer;
  scatteringBoundTransmittanceView: GPUTextureView | null;
  scatteringBoundShBuffer: GPUBuffer | null;
  beerShadowPlaceholderTexture: GPUTexture;
  beerShadowPlaceholderView: GPUTextureView;
  beerShadowSampler: GPUSampler;
  scatteringBoundBeerShadowView: GPUTextureView | null;
  paramsBuffer: GPUBuffer;
  paramsData: Float32Array;
  paramsU32: Uint32Array;
  compositeShaderModule: GPUShaderModule;
  compositeBindGroupLayout: GPUBindGroupLayout;
  compositePipeline: GPURenderPipeline | null;
  compositePipelineEntry: {
    descriptor: WebGPURenderPipelineDescriptor;
    pipeline: GPURenderPipeline | null;
    pending: boolean;
  };
  compositeUniformBuffer: GPUBuffer;
  compositeUniformData: Float32Array;
  compositeSampler: GPUSampler;
  compositeBindGroups: [
    FogCompositeBindGroupEntry | null,
    FogCompositeBindGroupEntry | null,
  ];
  compositeBindGroupNextSlot: number;
}

export function getOrCreateFogTemporalResolveBindGroup(
  device: GPUDevice,
  resources: Pick<
    VolumetricFogResources,
    | "temporalResolveBindGroupLayout"
    | "temporalUniformBuffer"
    | "temporalSampler"
    | "temporalResolveBindGroups"
    | "temporalResolveBindGroupNextSlot"
  >,
  currentView: GPUTextureView,
  readView: GPUTextureView,
  writeView: GPUTextureView,
): GPUBindGroup {
  for (let i = 0; i < resources.temporalResolveBindGroups.length; i++) {
    const entry = resources.temporalResolveBindGroups[i];
    if (
      entry?.layout === resources.temporalResolveBindGroupLayout &&
      entry.uniformBuffer === resources.temporalUniformBuffer &&
      entry.currentView === currentView &&
      entry.readView === readView &&
      entry.sampler === resources.temporalSampler &&
      entry.writeView === writeView
    ) {
      return entry.bindGroup;
    }
  }

  const bindGroup = device.createBindGroup({
    label: "VolumetricFog_TemporalResolveBindGroup",
    layout: resources.temporalResolveBindGroupLayout,
    entries: [
      { binding: 0, resource: { buffer: resources.temporalUniformBuffer } },
      { binding: 1, resource: currentView },
      { binding: 2, resource: readView },
      { binding: 3, resource: resources.temporalSampler },
      { binding: 4, resource: writeView },
    ],
  });
  const slot = resources.temporalResolveBindGroupNextSlot;
  resources.temporalResolveBindGroups[slot] = {
    layout: resources.temporalResolveBindGroupLayout,
    uniformBuffer: resources.temporalUniformBuffer,
    currentView,
    readView,
    sampler: resources.temporalSampler,
    writeView,
    bindGroup,
  };
  resources.temporalResolveBindGroupNextSlot = (slot + 1) & 1;
  return bindGroup;
}

export function clearFogTemporalResolveBindGroupCache(
  resources: Pick<
    VolumetricFogResources,
    "temporalResolveBindGroups" | "temporalResolveBindGroupNextSlot"
  >,
): void {
  resources.temporalResolveBindGroups = [null, null];
  resources.temporalResolveBindGroupNextSlot = 0;
}

export function getOrCreateFogCompositeBindGroup(
  device: GPUDevice,
  resources: Pick<
    VolumetricFogResources,
    | "compositeBindGroupLayout"
    | "compositeUniformBuffer"
    | "compositeSampler"
    | "compositeBindGroups"
    | "compositeBindGroupNextSlot"
  >,
  colorView: GPUTextureView,
  depthView: GPUTextureView,
  outputFormat: GPUTextureFormat,
  fogSourceView: GPUTextureView,
  cloudColor: GPUTextureView = colorView,
  cloudRange: GPUTextureView = depthView,
): GPUBindGroup {
  for (let i = 0; i < resources.compositeBindGroups.length; i++) {
    const entry = resources.compositeBindGroups[i];
    if (
      entry?.layout === resources.compositeBindGroupLayout &&
      entry.uniformBuffer === resources.compositeUniformBuffer &&
      entry.sampler === resources.compositeSampler &&
      entry.colorView === colorView &&
      entry.depthView === depthView &&
      entry.outputFormat === outputFormat &&
      entry.fogSourceView === fogSourceView &&
      entry.cloudColor === cloudColor &&
      entry.cloudRange === cloudRange
    ) {
      return entry.bindGroup;
    }
  }

  const bindGroup = device.createBindGroup({
    label: "VolumetricFog_CompositeBindGroup",
    layout: resources.compositeBindGroupLayout,
    entries: [
      { binding: 0, resource: { buffer: resources.compositeUniformBuffer } },
      { binding: 1, resource: resources.compositeSampler },
      { binding: 2, resource: colorView },
      { binding: 3, resource: depthView },
      { binding: 4, resource: fogSourceView },
      // Reuse existing sampled views when no layer was recorded. The
      // uniform disables the cloud read in that case.
      { binding: 5, resource: cloudColor },
      { binding: 6, resource: cloudRange },
    ],
  });
  const slot = resources.compositeBindGroupNextSlot;
  resources.compositeBindGroups[slot] = {
    layout: resources.compositeBindGroupLayout,
    uniformBuffer: resources.compositeUniformBuffer,
    sampler: resources.compositeSampler,
    colorView,
    depthView,
    outputFormat,
    fogSourceView,
    cloudColor,
    cloudRange,
    bindGroup,
  };
  resources.compositeBindGroupNextSlot = (slot + 1) & 1;
  return bindGroup;
}

export function clearFogCompositeBindGroupCache(
  resources: Pick<
    VolumetricFogResources,
    "compositeBindGroups" | "compositeBindGroupNextSlot"
  >,
): void {
  resources.compositeBindGroups = [null, null];
  resources.compositeBindGroupNextSlot = 0;
}
