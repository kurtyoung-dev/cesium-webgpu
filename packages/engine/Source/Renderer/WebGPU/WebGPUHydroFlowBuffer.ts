/**
 * Shared per-device WebGPU read-only storage buffer manager for
 * {@link HydroFlowClipmap} (`288 KiB` default / `384 KiB` high, `80 B`
 * zero placeholder when disabled).
 *
 * One persistent `GPUBuffer` per `(GPUDevice, HydroFlowClipmap)` is shared
 * between globe terrain (`@group(2) @binding(14)`) and spectral ocean
 * (`@group(0) @binding(16)`), eliminating duplicate VRAM and preserving
 * 100% bind-group cache hit rate.
 *
 * @module Renderer/WebGPU/WebGPUHydroFlowBuffer
 */

import { gpuData } from "./webgpuTypeHelpers.js";

export interface HydroFlowBufferSource {
  readonly enabled: boolean;
  readonly version: number;
  readonly gpuByteLength: number;
  isDestroyed(): boolean;
  getGpuBufferBytes(): Uint8Array;
}

interface DeviceHydroFlowState {
  placeholder: GPUBuffer;
  activeBuffer: GPUBuffer | null;
  activeByteLength: number;
  lastSource: HydroFlowBufferSource | null;
  lastVersion: number;
}

// 64 B header (enabled = 0.0) + 8 B (1 packed vec2<u32> texel), rounded up to
// the 16-byte struct alignment of `array<vec4<f32>, 4>` = 80 B minimum binding
// size required by WebGPU validation.
const PLACEHOLDER_BYTES = 80;
export { PLACEHOLDER_BYTES as HYDRO_FLOW_MIN_BINDING_BYTES };

const deviceStateMap = new WeakMap<GPUDevice, DeviceHydroFlowState>();

function ensureDeviceState(device: GPUDevice): DeviceHydroFlowState {
  let state = deviceStateMap.get(device);
  if (state) {
    return state;
  }
  const placeholder = device.createBuffer({
    label: "HydroFlowClipmap disabled placeholder (80 B)",
    size: PLACEHOLDER_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(placeholder, 0, new Uint8Array(PLACEHOLDER_BYTES));
  state = {
    placeholder,
    activeBuffer: null,
    activeByteLength: 0,
    lastSource: null,
    lastVersion: -1,
  };
  deviceStateMap.set(device, state);
  return state;
}

/**
 * Returns the persistent 80-byte all-zero placeholder buffer for a `GPUDevice`.
 */
export function getPlaceholderHydroFlowBuffer(device: GPUDevice): GPUBuffer {
  return ensureDeviceState(device).placeholder;
}

/**
 * Synchronizes the device-shared `HydroFlowClipmap` `GPUBuffer` when `version`
 * advances and returns the buffer handle to bind. Returns the 80-byte zero
 * placeholder with zero active VRAM allocation whenever the clipmap is absent
 * or disabled.
 */
export function syncHydroFlowGpuBuffer(
  device: GPUDevice,
  source: HydroFlowBufferSource | null | undefined,
): GPUBuffer {
  const state = ensureDeviceState(device);
  if (!source || !source.enabled || source.isDestroyed()) {
    return state.placeholder;
  }

  const byteLen = Math.max(PLACEHOLDER_BYTES, source.gpuByteLength | 0);
  if (!state.activeBuffer || state.activeByteLength !== byteLen) {
    if (state.activeBuffer) {
      state.activeBuffer.destroy();
    }
    state.activeBuffer = device.createBuffer({
      label: `HydroFlowClipmap shared storage (${byteLen} B)`,
      size: byteLen,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    state.activeByteLength = byteLen;
    state.lastSource = null;
    state.lastVersion = -1;
  }

  if (state.lastSource !== source || state.lastVersion !== source.version) {
    device.queue.writeBuffer(
      state.activeBuffer,
      0,
      gpuData(source.getGpuBufferBytes()),
    );
    state.lastSource = source;
    state.lastVersion = source.version;
  }
  return state.activeBuffer;
}

/**
 * The buffer the FFT ocean binds for its surface-flow storage binding. While a
 * hydro-flow clipmap is enabled it is the device-shared clipmap buffer.
 * Otherwise it is a zeroed placeholder owned by `owner` (`header0.x = 0`, flow
 * off), created once and destroyed with the owner's other GPU handles, so an
 * ocean without flow advection leaves no device-shared allocation behind.
 */
export function resolveOceanHydroFlowBuffer(
  device: GPUDevice,
  owner: { hydroFlowPlaceholder?: GPUBuffer | null },
  source: HydroFlowBufferSource | null | undefined,
): GPUBuffer {
  if (source && source.enabled && !source.isDestroyed()) {
    return syncHydroFlowGpuBuffer(device, source);
  }
  if (!owner.hydroFlowPlaceholder) {
    // WebGPU zero-initializes new buffers, which is the disabled header.
    owner.hydroFlowPlaceholder = device.createBuffer({
      label: "Ocean hydro-flow disabled placeholder (80 B)",
      size: PLACEHOLDER_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
  }
  return owner.hydroFlowPlaceholder;
}

/**
 * Releases cached hydro-flow buffers associated with a destroyed `GPUDevice`.
 */
export function releaseHydroFlowGpuBuffers(device: GPUDevice | null): void {
  if (!device) {
    return;
  }
  const state = deviceStateMap.get(device);
  if (!state) {
    return;
  }
  state.placeholder.destroy();
  if (state.activeBuffer) {
    state.activeBuffer.destroy();
  }
  deviceStateMap.delete(device);
}
