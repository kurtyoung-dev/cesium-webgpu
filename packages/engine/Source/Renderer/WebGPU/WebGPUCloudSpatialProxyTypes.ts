/// <reference types="@webgpu/types" />
import type { PackedWeatherSnapshot } from "../../Scene/Weather/WeatherProvider.js";
import type { CloudFormedMomentsPublication } from "./WebGPUCloudFormedMoments.js";

export type CloudSpatialTriple = readonly [number, number, number];

export interface CloudSpatialProxyOptions {
  cloudSpatialHlod?: boolean;
  cloudSpatialImpostor?: boolean;
  cloudSpatialProxyJointDecks?: boolean;
  cloudSpatialProxyFormedMoments?: boolean;
  cloudSpatialProxyFormedDomain?: readonly [number, number, number, number];
  cloudSpatialProxyWidth?: number;
  cloudSpatialProxyHeightSamples?: number;
  cloudSpatialProxyRowsPerFrame?: number;
}

export interface CloudSpatialProxyInputs {
  device: GPUDevice;
  resourceGeneration: number;
  source: string;
  definesHi: number;
  definesExt: number;
  sampledTextures: number;
  storageBuffers: number;
  shape: GPUTextureView;
  detail: GPUTextureView;
  noiseSampler: GPUSampler;
  shapeKey: object;
  detailKey: object;
  noiseGeneration: number;
  weather: GPUTextureView;
  weatherSampler: GPUSampler;
  publication: PackedWeatherSnapshot;
  previousWeather?: GPUTextureView;
  previousPublication?: PackedWeatherSnapshot;
  materialBuffer?: GPUBuffer;
  materialGeneration: number;
  typedMaterials: boolean;
  populations: boolean;
  vertical: boolean;
  geographic: boolean;
  transition: boolean;
  formedMoments?: CloudFormedMomentsPublication;
  // Captures the renderer's preparation lease and publication owner.
  current(): boolean;
}

export interface CloudSpatialProxyRequest {
  inputs: CloudSpatialProxyInputs;
  data: Float32Array;
  wind: CloudSpatialTriple;
  options: CloudSpatialProxyOptions;
}

export interface CloudSpatialProxySourceSnapshot {
  readonly inputs: Readonly<CloudSpatialProxyInputs>;
  readonly material: Float32Array;
  readonly wind: CloudSpatialTriple;
  readonly width: number;
  readonly heightSamples: number;
  readonly layers: number;
  current(): boolean;
  matches(request: CloudSpatialProxyRequest): boolean;
}

export interface CloudSpatialProxyEncoderOwner {
  enqueueAfterCommandEncoderSubmit(
    encoder: GPUCommandEncoder,
    callback: (submitted: boolean) => void,
  ): boolean;
}
