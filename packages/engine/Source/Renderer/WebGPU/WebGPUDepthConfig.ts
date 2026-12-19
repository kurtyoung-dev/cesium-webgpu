/// <reference types="@webgpu/types" />
/**
 * Per-device WebGPU scene depth format and Reverse-Z configuration.
 *
 * Centralizes scene/pick depth-stencil format selection, clear-depth polarity,
 * comparison-function inversion, polygon-offset sign inversion, and shader
 * depth-linearization mode encoding so render targets, pipeline caches, and
 * depth-consuming passes stay coherent on a single device contract.
 *
 * Unregistered devices (such as minimal unit-test mock devices created outside
 * `WebGPUContext`) default to Forward-Z with `"depth24plus-stencil8"` so
 * standalone pipeline and render-target specs retain deterministic defaults.
 * `WebGPUContext` registers each initialized device with `"depth32float-stencil8"`
 * and Reverse-Z (`near = 1.0`, `far = 0.0`) whenever the device grants
 * `"depth32float-stencil8"`, falling back cleanly to Forward-Z when unavailable.
 *
 * @module WebGPUDepthConfig
 * @private
 */

import {
  getDeviceDepthConfig,
  getSceneClearDepth,
  getSceneDepthFormat,
  getSceneFarDepth,
  getSceneNearDepth,
  isDeviceReverseZ,
  registerDeviceDepthConfig,
  resolveSceneDepthCompare,
  resolveSceneDepthStencil,
  type WebGPUDeviceDepthConfig,
} from "./WebGPUDeviceInvalidationBus.js";
import { isWebGPULogDepthActive } from "./WebGPULogDepth.js";

// Reverse-Z visibility resolves explicitly write camera-wide logarithmic depth.
// Ordinary depth copies retain their producer's encoding.
const convertedCloudDepthViews = new WeakSet<GPUTextureView>();

export function recordCloudDepthConversion(
  view: GPUTextureView,
  convertedToLogDepth: boolean,
): GPUTextureView {
  if (convertedToLogDepth) {
    convertedCloudDepthViews.add(view);
  } else {
    convertedCloudDepthViews.delete(view);
  }
  return view;
}

export function isConvertedCloudLogDepth(view: GPUTextureView): boolean {
  return convertedCloudDepthViews.has(view);
}

export type { WebGPUDeviceDepthConfig };
export {
  getDeviceDepthConfig,
  getSceneClearDepth,
  getSceneDepthFormat,
  getSceneFarDepth,
  getSceneNearDepth,
  isDeviceReverseZ,
  registerDeviceDepthConfig,
  resolveSceneDepthCompare,
  resolveSceneDepthStencil,
};

/**
 * Numerical mode scalar consumed by post-process, G-buffer, and volumetric
 * shaders that linearize or unproject scene depth:
 * - `0.0`: Forward-Z hyperbolic (`[0, 1]`, `0` = near, `1` = far/sky)
 * - `1.0`: Forward-Z logarithmic (`[0, 1]`, `0` = near, `1` = far/sky)
 * - `2.0`: Reverse-Z 32-bit float (`[1, 0]`, `1` = near, `0` = far/sky)
 */
export const DEPTH_MODE_FORWARD_Z = 0.0;
export const DEPTH_MODE_LOG_DEPTH = 1.0;
export const DEPTH_MODE_REVERSE_Z = 2.0;

export function getPackedGlobeDepthFormat(
  device: GPUDevice | null | undefined,
): GPUTextureFormat {
  if (
    device &&
    isDeviceReverseZ(device) === true &&
    device.features?.has?.("float32-filterable" as GPUFeatureName) === true
  ) {
    return "rgba32float";
  }
  return "rgba8unorm";
}

export function normalizeDepthModeFlag(
  modeOrLogActive: boolean | number,
): number {
  if (typeof modeOrLogActive === "number") {
    return modeOrLogActive;
  }
  return modeOrLogActive ? DEPTH_MODE_LOG_DEPTH : DEPTH_MODE_FORWARD_Z;
}

export function resolveSceneDepthMode(
  context:
    | {
        readonly _logDepthWriteEnabled?: boolean;
        readonly _reverseZ?: boolean;
      }
    | null
    | undefined,
  frameState: { readonly useLogDepth?: boolean } | null | undefined,
): number {
  if (isWebGPULogDepthActive(context, frameState) === true) {
    return DEPTH_MODE_LOG_DEPTH;
  }
  if (context?._reverseZ === true) {
    return DEPTH_MODE_REVERSE_Z;
  }
  return DEPTH_MODE_FORWARD_Z;
}
