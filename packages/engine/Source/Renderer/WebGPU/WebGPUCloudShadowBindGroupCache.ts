import type { CloudWeatherTransitionBindings } from "./WebGPUCloudWeatherTransition.js";

export interface CloudShadowBindGroupCacheEntry {
  layout: GPUBindGroupLayout;
  cloudUniformBuffer: GPUBuffer;
  weatherView: GPUTextureView;
  weatherSampler: GPUSampler;
  shapeView: GPUTextureView;
  detailView: GPUTextureView;
  noiseSampler: GPUSampler;
  lutSampler?: GPUSampler;
  shadowUniformBuffer: GPUBuffer;
  shadowUniformOffset: number;
  shadowUniformSize: number;
  materialFlowBuffer?: GPUBuffer;
  weatherTransition?: CloudWeatherTransitionBindings;
  weatherMaterialBuffer: GPUBuffer;
  occupancyView?: GPUTextureView;
  occupancyUniformBuffer?: GPUBuffer;
  densityCacheView?: GPUTextureView;
  densityCacheUniform?: GPUBuffer;
  densityCacheUniformSize: number;
  deepShadowView?: GPUTextureView;
  deepShadowUniform?: GPUBuffer;
  bindGroup: GPUBindGroup;
}

export type CloudShadowBindGroupCache = [
  CloudShadowBindGroupCacheEntry | null,
  CloudShadowBindGroupCacheEntry | null,
  CloudShadowBindGroupCacheEntry | null,
  CloudShadowBindGroupCacheEntry | null,
];

export function createCloudShadowBindGroupCache(): CloudShadowBindGroupCache {
  return [null, null, null, null];
}

export function getOrCreateCloudShadowBindGroup(
  device: GPUDevice,
  cache: CloudShadowBindGroupCache,
  slot: number,
  layout: GPUBindGroupLayout,
  cloudUniformBuffer: GPUBuffer,
  weatherView: GPUTextureView,
  weatherSampler: GPUSampler,
  shapeView: GPUTextureView,
  detailView: GPUTextureView,
  noiseSampler: GPUSampler,
  shadowUniformBuffer: GPUBuffer,
  shadowUniformOffset: number,
  shadowUniformSize: number,
  materialFlowBuffer: GPUBuffer | undefined,
  occupancyView: GPUTextureView | undefined,
  occupancyUniformBuffer: GPUBuffer | undefined,
  densityCacheView: GPUTextureView | undefined,
  densityCacheUniform: GPUBuffer | undefined,
  deepShadowView: GPUTextureView | undefined,
  deepShadowUniform: GPUBuffer | undefined,
  weatherTransition: CloudWeatherTransitionBindings | undefined,
  weatherMaterialBuffer: GPUBuffer,
  densityCacheUniformSize: number = 48,
  lutSampler: GPUSampler | undefined = undefined,
): GPUBindGroup {
  // Binding 31 is mandatory in the CloudShadow layout; a group without it is invalid.
  if (!weatherMaterialBuffer) {
    throw new TypeError(
      "Cloud shadow bind group requires the weather material buffer for binding 31.",
    );
  }
  const entry = cache[slot];
  if (
    entry?.layout === layout &&
    entry.cloudUniformBuffer === cloudUniformBuffer &&
    entry.weatherView === weatherView &&
    entry.weatherSampler === weatherSampler &&
    entry.shapeView === shapeView &&
    entry.detailView === detailView &&
    entry.noiseSampler === noiseSampler &&
    entry.lutSampler === lutSampler &&
    entry.shadowUniformBuffer === shadowUniformBuffer &&
    entry.shadowUniformOffset === shadowUniformOffset &&
    entry.shadowUniformSize === shadowUniformSize &&
    entry.materialFlowBuffer === materialFlowBuffer &&
    entry.weatherTransition === weatherTransition &&
    entry.weatherMaterialBuffer === weatherMaterialBuffer &&
    entry.occupancyView === occupancyView &&
    entry.occupancyUniformBuffer === occupancyUniformBuffer &&
    entry.densityCacheView === densityCacheView &&
    entry.densityCacheUniform === densityCacheUniform &&
    entry.densityCacheUniformSize === densityCacheUniformSize &&
    entry.deepShadowView === deepShadowView &&
    entry.deepShadowUniform === deepShadowUniform
  ) {
    return entry.bindGroup;
  }

  const bindGroup = device.createBindGroup({
    layout,
    entries: [
      { binding: 3, resource: { buffer: cloudUniformBuffer } },
      { binding: 4, resource: weatherView },
      { binding: 5, resource: weatherSampler },
      { binding: 6, resource: shapeView },
      { binding: 7, resource: detailView },
      { binding: 8, resource: noiseSampler },
      ...(lutSampler ? [{ binding: 12, resource: lutSampler }] : []),
      { binding: 31, resource: { buffer: weatherMaterialBuffer } },
      ...(materialFlowBuffer
        ? [
            { binding: 15, resource: { buffer: materialFlowBuffer } },
            {
              binding: 29,
              resource: weatherTransition?.weatherView ?? weatherView,
            },
            {
              binding: 30,
              resource: {
                buffer:
                  weatherTransition?.materialFlowBuffer ?? materialFlowBuffer,
              },
            },
          ]
        : []),
      ...(occupancyView && occupancyUniformBuffer
        ? [
            { binding: 17, resource: occupancyView },
            {
              binding: 18,
              resource: { buffer: occupancyUniformBuffer, size: 32 },
            },
          ]
        : []),
      ...(densityCacheView && densityCacheUniform
        ? [
            { binding: 20, resource: densityCacheView },
            {
              binding: 21,
              resource: {
                buffer: densityCacheUniform,
                size: densityCacheUniformSize,
              },
            },
          ]
        : []),
      ...(deepShadowView && deepShadowUniform
        ? [
            { binding: 22, resource: deepShadowView },
            { binding: 23, resource: { buffer: deepShadowUniform, size: 112 } },
          ]
        : []),
      {
        binding: 13,
        resource: {
          buffer: shadowUniformBuffer,
          offset: shadowUniformOffset,
          size: shadowUniformSize,
        },
      },
    ],
  });
  cache[slot] = {
    layout,
    cloudUniformBuffer,
    weatherView,
    weatherSampler,
    shapeView,
    detailView,
    noiseSampler,
    lutSampler,
    shadowUniformBuffer,
    shadowUniformOffset,
    shadowUniformSize,
    materialFlowBuffer,
    weatherTransition,
    weatherMaterialBuffer,
    occupancyView,
    occupancyUniformBuffer,
    densityCacheView,
    densityCacheUniform,
    densityCacheUniformSize,
    deepShadowView,
    deepShadowUniform,
    bindGroup,
  };
  return bindGroup;
}
