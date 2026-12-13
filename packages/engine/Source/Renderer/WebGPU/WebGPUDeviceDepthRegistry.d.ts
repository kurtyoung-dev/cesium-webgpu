/// <reference types="@webgpu/types" />

export interface WebGPUDeviceDepthConfig {
  readonly depthFormat: GPUTextureFormat;
  readonly reverseZ: boolean;
}

export declare function registerDeviceDepthConfig(
  device: GPUDevice,
  config: WebGPUDeviceDepthConfig,
): void;

export declare function getDeviceDepthConfig(
  device: GPUDevice | null | undefined,
): WebGPUDeviceDepthConfig;

export declare function getSceneDepthFormat(
  device: GPUDevice | null | undefined,
): GPUTextureFormat;

export declare function isDeviceReverseZ(
  device: GPUDevice | null | undefined,
): boolean;

export declare function getSceneClearDepth(
  device: GPUDevice | null | undefined,
): number;

export declare function getSceneNearDepth(
  device: GPUDevice | null | undefined,
): number;

export declare function getSceneFarDepth(
  device: GPUDevice | null | undefined,
): number;

export declare function resolveSceneDepthCompare(
  compare: GPUCompareFunction | undefined,
  reverseZ: boolean,
): GPUCompareFunction;

export declare function isSceneDepthStencilResolved(
  depthStencil: GPUDepthStencilState | undefined,
): boolean;

export declare function resolveSceneDepthStencil(
  device: GPUDevice | null | undefined,
  depthStencil: GPUDepthStencilState | undefined,
): GPUDepthStencilState | undefined;

export default resolveSceneDepthStencil;
