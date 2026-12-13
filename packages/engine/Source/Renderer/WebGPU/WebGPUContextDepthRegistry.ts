/// <reference types="@webgpu/types" />
/**
 * Per-context scene depth configuration registry + active-device pointer
 * so multiple `WebGPUContext` instances (Forward-Z and Reverse-Z) sharing one
 * `GPUDevice` resolve their own depth format, clear value, and compare mode
 * without mutating `globalThis` when only default Forward-Z contexts exist.
 *
 * @module WebGPUContextDepthRegistry
 * @private
 */

export interface ContextSceneDepthConfig {
  readonly depthFormat: GPUTextureFormat;
  readonly reverseZ: boolean;
}

const CONTEXT_DEPTH_CONFIGS_KEY = Symbol.for(
  "cesium.webgpu.contextDepthConfigs",
);
const ACTIVE_DEPTH_CONTEXT_KEY = Symbol.for(
  "cesium.webgpu.activeDepthContextByDevice",
);

const globalStore = globalThis as Record<PropertyKey, unknown>;

function getContextDepthMap(
  create: boolean,
): WeakMap<object, ContextSceneDepthConfig> | undefined {
  let store = globalStore[CONTEXT_DEPTH_CONFIGS_KEY] as
    WeakMap<object, ContextSceneDepthConfig> | undefined;
  if (!store && create) {
    store = new WeakMap<object, ContextSceneDepthConfig>();
    globalStore[CONTEXT_DEPTH_CONFIGS_KEY] = store;
  }
  return store;
}

function getActiveDeviceContextMap(
  create: boolean,
): WeakMap<GPUDevice, object> | undefined {
  let store = globalStore[ACTIVE_DEPTH_CONTEXT_KEY] as
    WeakMap<GPUDevice, object> | undefined;
  if (!store && create) {
    store = new WeakMap<GPUDevice, object>();
    globalStore[ACTIVE_DEPTH_CONTEXT_KEY] = store;
  }
  return store;
}

export function registerContextDepthConfig(
  context: object,
  config: ContextSceneDepthConfig,
): void {
  getContextDepthMap(true)!.set(context, {
    depthFormat: config.depthFormat,
    reverseZ: config.reverseZ,
  });
}

export function unregisterContextDepthConfig(context: object): void {
  getContextDepthMap(false)?.delete(context);
}

export function getRegisteredContextDepthConfig(
  context: object | null | undefined,
): Readonly<ContextSceneDepthConfig> | undefined {
  if (!context) {
    return undefined;
  }
  return getContextDepthMap(false)?.get(context);
}

export function setActiveDepthContextForDevice(
  device: GPUDevice | null | undefined,
  context: object | null,
): void {
  if (!device) {
    return;
  }
  if (context === null) {
    getActiveDeviceContextMap(false)?.delete(device);
  } else {
    getActiveDeviceContextMap(true)!.set(device, context);
  }
}

export function getActiveDepthContextConfigForDevice(
  device: GPUDevice | null | undefined,
): Readonly<ContextSceneDepthConfig> | undefined {
  if (!device) {
    return undefined;
  }
  const activeContext = getActiveDeviceContextMap(false)?.get(device);
  if (!activeContext) {
    return undefined;
  }
  return getContextDepthMap(false)?.get(activeContext);
}
