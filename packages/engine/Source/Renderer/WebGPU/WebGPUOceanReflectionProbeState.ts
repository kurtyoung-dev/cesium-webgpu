/**
 * Per-draw state of the ocean sky and cloud reflection probe: its layout
 * constants, the state and fallback records kept per owner, the 1x1
 * fallback binding and the per-draw texture, view, sampler and uniform
 * allocation.
 *
 * @private
 */
import {
  CLOUD_CLIPMAP_UNIFORM_FLOATS,
  CLOUD_STORM_STAMP_BUFFER_BYTES,
} from "./WebGPUCloudToroidalClipmap.js";

export const OCEAN_REFLECTION_PROBE_W = 128;
export const OCEAN_REFLECTION_PROBE_H = 64;
export const OCEAN_REFLECTION_PROBE_MIPS = 4;
export const PROBE_GRID_OFFSET = 40;
export const PROBE_STORM_OFFSET =
  PROBE_GRID_OFFSET + CLOUD_CLIPMAP_UNIFORM_FLOATS;
const PROBE_UNIFORM_FLOATS =
  PROBE_STORM_OFFSET + CLOUD_STORM_STAMP_BUFFER_BYTES / 4;
const PROBE_UNIFORM_BYTES = PROBE_UNIFORM_FLOATS * 4;

export interface DeviceReflectionProbeState {
  device: GPUDevice;
  probeTexture: GPUTexture;
  probeSampleView: GPUTextureView;
  mipReadViews: GPUTextureView[];
  mipWriteViews: GPUTextureView[];
  fallback2DTexture: GPUTexture;
  fallback2DView: GPUTextureView;
  previous: Float32Array;
  uniformBuffer: GPUBuffer;
  uniformScratch: Float32Array;
  clampSampler: GPUSampler;
  repeatSampler: GPUSampler;
  bakeBgl: GPUBindGroupLayout | null;
  mipBgl: GPUBindGroupLayout | null;
  bakePipeline: GPUComputePipeline | null;
  mipPipeline: GPUComputePipeline | null;
  mipBindGroups: GPUBindGroup[];
  pipelinesRequested: boolean;
  pipelinesFailed: boolean;
  hasValidBake: boolean;
  lastRevision: number;
  lastSkyRevision: number;
  generation: number;
  cachedBakeBG: GPUBindGroup | null;
  lastSkyView: GPUTextureView | null;
  lastMsView: GPUTextureView | null;
  lastCloudView: GPUTextureView | null;
}

// Views can share an FFT simulation while recording into independent encoders.
// Never overwrite another draw's reflection texture or uniform buffer.
export const probeStateByOwner = new WeakMap<
  object,
  DeviceReflectionProbeState
>();

/**
 * What the ocean binds while the probe has never been requested for this draw:
 * a zeroed 1x1 texture (alpha 0, so the surface shader takes its analytic sky
 * probe) and the clamp sampler its sky lookups use.
 */
interface ProbeFallbackState {
  device: GPUDevice;
  texture: GPUTexture;
  view: GPUTextureView;
  clampSampler: GPUSampler;
}

export const probeFallbackByOwner = new WeakMap<object, ProbeFallbackState>();

export function ensureProbeFallback(
  device: GPUDevice,
  owner: object,
): ProbeFallbackState {
  let fallback = probeFallbackByOwner.get(owner);
  if (fallback?.device === device) {
    return fallback;
  }
  if (fallback) {
    try {
      fallback.texture.destroy();
    } catch {
      // Lost-device handle may throw on destroy.
    }
  }
  const texture = device.createTexture({
    label: "Ocean probe unbaked 1x1 rgba16float fallback",
    size: { width: 1, height: 1, depthOrArrayLayers: 1 },
    format: "rgba16float",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  fallback = {
    device,
    texture,
    view: texture.createView({ dimension: "2d" }),
    clampSampler: device.createSampler({
      label: "Ocean probe clamp sampler",
      magFilter: "linear",
      minFilter: "linear",
      mipmapFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    }),
  };
  probeFallbackByOwner.set(owner, fallback);
  return fallback;
}

export function ensureDeviceProbeResources(
  device: GPUDevice,
  owner: object,
): DeviceReflectionProbeState {
  let state = probeStateByOwner.get(owner);
  if (state?.device === device) {
    return state;
  }
  const probeTexture = device.createTexture({
    label: "Ocean Sky+Cloud octahedral probe (128x64 rgba16float)",
    size: {
      width: OCEAN_REFLECTION_PROBE_W,
      height: OCEAN_REFLECTION_PROBE_H,
      depthOrArrayLayers: 1,
    },
    mipLevelCount: OCEAN_REFLECTION_PROBE_MIPS,
    format: "rgba16float",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
  });
  const probeSampleView = probeTexture.createView({
    label: "Ocean Sky+Cloud probe sample view",
    dimension: "2d",
    baseMipLevel: 0,
    mipLevelCount: OCEAN_REFLECTION_PROBE_MIPS,
  });
  const mipReadViews: GPUTextureView[] = [];
  const mipWriteViews: GPUTextureView[] = [];
  for (let m = 0; m < OCEAN_REFLECTION_PROBE_MIPS; m++) {
    mipWriteViews.push(
      probeTexture.createView({
        dimension: "2d",
        baseMipLevel: m,
        mipLevelCount: 1,
      }),
    );
    if (m < OCEAN_REFLECTION_PROBE_MIPS - 1) {
      mipReadViews.push(
        probeTexture.createView({
          dimension: "2d",
          baseMipLevel: m,
          mipLevelCount: 1,
        }),
      );
    }
  }
  // The unbaked view may still be on a queued draw. Transfer its lifetime
  // to the same owner as the first bake without changing the binding.
  const {
    texture: fallback2DTexture,
    view: fallback2DView,
    clampSampler,
  } = ensureProbeFallback(device, owner);

  const uniformBuffer = device.createBuffer({
    label: "Ocean probe params UB",
    size: PROBE_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const repeatSampler = device.createSampler({
    label: "Ocean probe repeat sampler",
    magFilter: "linear",
    minFilter: "linear",
    addressModeU: "repeat",
    addressModeV: "repeat",
    addressModeW: "clamp-to-edge",
  });

  state = {
    device,
    probeTexture,
    probeSampleView,
    mipReadViews,
    mipWriteViews,
    fallback2DTexture,
    fallback2DView,
    previous: new Float32Array(PROBE_UNIFORM_FLOATS),
    uniformBuffer,
    uniformScratch: new Float32Array(PROBE_UNIFORM_FLOATS),
    clampSampler,
    repeatSampler,
    bakeBgl: null,
    mipBgl: null,
    bakePipeline: null,
    mipPipeline: null,
    mipBindGroups: [],
    pipelinesRequested: false,
    pipelinesFailed: false,
    hasValidBake: false,
    lastRevision: -1,
    lastSkyRevision: -1,
    generation: 0,
    cachedBakeBG: null,
    lastSkyView: null,
    lastMsView: null,
    lastCloudView: null,
  };
  probeFallbackByOwner.delete(owner);
  probeStateByOwner.set(owner, state);
  return state;
}
