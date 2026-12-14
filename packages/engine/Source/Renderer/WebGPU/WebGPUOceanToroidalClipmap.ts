/// <reference types="@webgpu/types" />
/**
 * Per-device WebGPU resource bridge sharing the globe's 5-ring toroidal
 * hydrography and bathymetry clipmap (`rgba8unorm` `2d-array`) with the FFT
 * ocean renderer (`@group(0) @binding(17)` uniform block + `@binding(18)`
 * texture array) at zero extra texture VRAM.
 *
 * When no globe toroidal clipmap is active, binds a tiny `1x1x10` zero
 * `2d-array` fallback texture and a zeroed 192-byte uniform buffer
 * (`clipmapControl.x = 0.0`) so standalone `OceanSurfacePrimitive` draws
 * early-out in one instruction and stay byte-identical.
 *
 * @private
 */
import { gpuData } from "./webgpuTypeHelpers.js";

export const OCEAN_TOROIDAL_CLIPMAP_UNIFORM_FLOATS = 48;
export const OCEAN_TOROIDAL_CLIPMAP_UNIFORM_BYTES =
  OCEAN_TOROIDAL_CLIPMAP_UNIFORM_FLOATS * 4;

export interface OceanToroidalClipmapContext {
  _globeToroidalClipmapView?: GPUTextureView | null;
  _globeToroidalClipmapUniformData?: Float32Array | null;
  _globeToroidalClipmapActive?: boolean;
  uniformState?: { frameState?: { frameNumber?: number } } | null;
}

interface DeviceOceanToroidalState {
  fallbackTexture: GPUTexture;
  fallbackView: GPUTextureView;
  uniformBuffer: GPUBuffer;
  zeroUniformBytes: Uint8Array;
  lastFrameNumber: number;
  lastActive: boolean;
  lastDataRef: Float32Array | null;
}

const deviceStateMap = new WeakMap<GPUDevice, DeviceOceanToroidalState>();

function ensureDeviceState(device: GPUDevice): DeviceOceanToroidalState {
  let state = deviceStateMap.get(device);
  if (state) {
    return state;
  }
  const fallbackTexture = device.createTexture({
    label: "Ocean toroidal clipmap inactive fallback (1x1x10)",
    size: { width: 1, height: 1, depthOrArrayLayers: 10 },
    format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const fallbackView = fallbackTexture.createView({
    label: "Ocean toroidal clipmap inactive fallback view",
    dimension: "2d-array",
    baseArrayLayer: 0,
    arrayLayerCount: 10,
  });
  const uniformBuffer = device.createBuffer({
    label: "Ocean toroidal clipmap UBO (192 B)",
    size: OCEAN_TOROIDAL_CLIPMAP_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const zeroUniformBytes = new Uint8Array(OCEAN_TOROIDAL_CLIPMAP_UNIFORM_BYTES);
  device.queue.writeBuffer(uniformBuffer, 0, gpuData(zeroUniformBytes));
  state = {
    fallbackTexture,
    fallbackView,
    uniformBuffer,
    zeroUniformBytes,
    lastFrameNumber: -1,
    lastActive: false,
    lastDataRef: null,
  };
  deviceStateMap.set(device, state);
  return state;
}

/**
 * Returns the live globe toroidal clipmap array view when published and active
 * on `context`, or `null` when inactive (used for bind-group invalidation).
 */
export function resolveLiveToroidalClipmapView(
  context: OceanToroidalClipmapContext | null | undefined,
): GPUTextureView | null {
  if (
    context?._globeToroidalClipmapActive === true &&
    context._globeToroidalClipmapView
  ) {
    return context._globeToroidalClipmapView;
  }
  return null;
}

/**
 * Synchronizes the per-device 192-byte toroidal clipmap uniform buffer at most
 * once per frame across all frustum slices and returns the uniform buffer and
 * texture array view to bind at `@group(0) @binding(17)` and `@binding(18)`.
 */
export function resolveOceanToroidalClipmapResources(
  device: GPUDevice,
  context: OceanToroidalClipmapContext | null | undefined,
): {
  uniformBuffer: GPUBuffer;
  clipmapView: GPUTextureView;
  liveView: GPUTextureView | null;
} {
  const state = ensureDeviceState(device);
  const liveView = resolveLiveToroidalClipmapView(context);
  const data = context?._globeToroidalClipmapUniformData ?? null;
  const active =
    liveView !== null &&
    data !== null &&
    data.length >= OCEAN_TOROIDAL_CLIPMAP_UNIFORM_FLOATS;

  if (active && liveView && data) {
    const frameNumber = context?.uniformState?.frameState?.frameNumber ?? -1;
    if (
      !state.lastActive ||
      frameNumber < 0 ||
      state.lastFrameNumber !== frameNumber ||
      state.lastDataRef !== data
    ) {
      device.queue.writeBuffer(
        state.uniformBuffer,
        0,
        data.buffer as ArrayBuffer,
        data.byteOffset,
        OCEAN_TOROIDAL_CLIPMAP_UNIFORM_BYTES,
      );
      state.lastFrameNumber = frameNumber;
      state.lastActive = true;
      state.lastDataRef = data;
    }
    return {
      uniformBuffer: state.uniformBuffer,
      clipmapView: liveView,
      liveView,
    };
  }

  if (state.lastActive) {
    device.queue.writeBuffer(
      state.uniformBuffer,
      0,
      gpuData(state.zeroUniformBytes),
    );
    state.lastActive = false;
    state.lastFrameNumber = -1;
    state.lastDataRef = null;
  }
  return {
    uniformBuffer: state.uniformBuffer,
    clipmapView: state.fallbackView,
    liveView: null,
  };
}

/**
 * Releases cached fallback texture and uniform buffer for a destroyed device.
 */
export function releaseOceanToroidalClipmapResources(
  device: GPUDevice | null,
): void {
  if (!device) {
    return;
  }
  const state = deviceStateMap.get(device);
  if (!state) {
    return;
  }
  try {
    state.fallbackTexture.destroy();
  } catch {
    // Lost-device handle may throw on destroy.
  }
  try {
    state.uniformBuffer.destroy();
  } catch {
    // Lost-device handle may throw on destroy.
  }
  deviceStateMap.delete(device);
}
