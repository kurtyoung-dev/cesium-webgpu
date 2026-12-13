/**
 * Per-device WebGPU scene depth format and Reverse-Z registry.
 *
 * Pure-JS module so raw Node ESM consumers (including standalone point-cloud
 * and EDL specs) and TypeScript renderer modules share a single WeakMap
 * authority without requiring TypeScript import resolution hooks.
 *
 * @module WebGPUDeviceDepthRegistry
 * @private
 */

const DEFAULT_DEVICE_DEPTH_CONFIG = Object.freeze({
  depthFormat: "depth24plus-stencil8",
  reverseZ: false,
});

const DEPTH_CONFIGS_KEY = Symbol.for("cesium.webgpu.deviceDepthConfigs");
const deviceDepthConfigs =
  globalThis[DEPTH_CONFIGS_KEY] ??
  (globalThis[DEPTH_CONFIGS_KEY] = new WeakMap());
const RESOLVED_SCENE_DEPTH_STENCIL = Symbol.for(
  "cesium.webgpu.resolvedSceneDepthStencil",
);

export function registerDeviceDepthConfig(device, config) {
  deviceDepthConfigs.set(device, {
    depthFormat: config.depthFormat,
    reverseZ: config.reverseZ,
  });
  try {
    device.__cesiumReverseZ = config.reverseZ === true;
  } catch {
    // Frozen mock devices remain tracked via deviceDepthConfigs WeakMap.
  }
}

export function getDeviceDepthConfig(device) {
  if (!device) {
    return DEFAULT_DEVICE_DEPTH_CONFIG;
  }
  return deviceDepthConfigs.get(device) ?? DEFAULT_DEVICE_DEPTH_CONFIG;
}

export function getSceneDepthFormat(device) {
  return getDeviceDepthConfig(device).depthFormat;
}

export function isDeviceReverseZ(device) {
  return getDeviceDepthConfig(device).reverseZ;
}

export function getSceneClearDepth(device) {
  return isDeviceReverseZ(device) ? 0.0 : 1.0;
}

export function getSceneNearDepth(device) {
  return isDeviceReverseZ(device) ? 1.0 : 0.0;
}

export function getSceneFarDepth(device) {
  return isDeviceReverseZ(device) ? 0.0 : 1.0;
}

export function resolveSceneDepthCompare(compare, reverseZ) {
  const fn = compare ?? "less-equal";
  if (!reverseZ) {
    return fn;
  }
  switch (fn) {
    case "less":
      return "greater";
    case "less-equal":
      return "greater-equal";
    case "greater":
      return "less";
    case "greater-equal":
      return "less-equal";
    default:
      return fn;
  }
}

export function isSceneDepthStencilResolved(depthStencil) {
  return Boolean(depthStencil && depthStencil[RESOLVED_SCENE_DEPTH_STENCIL]);
}

export function resolveSceneDepthStencil(device, depthStencil) {
  if (!depthStencil || depthStencil[RESOLVED_SCENE_DEPTH_STENCIL]) {
    return depthStencil;
  }
  const fmt = depthStencil.format;
  if (fmt !== "depth24plus-stencil8" && fmt !== "depth32float-stencil8") {
    return depthStencil;
  }
  const cfg = getDeviceDepthConfig(device);
  const nextFormat = cfg.depthFormat;
  if (!cfg.reverseZ && nextFormat === fmt) {
    return depthStencil;
  }
  const negateBias = (v) => (v === undefined || v === 0 ? v : -v);
  return {
    ...depthStencil,
    format: nextFormat,
    depthCompare: resolveSceneDepthCompare(
      depthStencil.depthCompare,
      cfg.reverseZ,
    ),
    depthBias: cfg.reverseZ
      ? negateBias(depthStencil.depthBias)
      : depthStencil.depthBias,
    depthBiasSlopeScale: cfg.reverseZ
      ? negateBias(depthStencil.depthBiasSlopeScale)
      : depthStencil.depthBiasSlopeScale,
    depthBiasClamp: cfg.reverseZ
      ? negateBias(depthStencil.depthBiasClamp)
      : depthStencil.depthBiasClamp,
    [RESOLVED_SCENE_DEPTH_STENCIL]: true,
  };
}

export default resolveSceneDepthStencil;
