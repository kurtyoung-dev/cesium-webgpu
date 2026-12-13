/// <reference types="@webgpu/types" />

/**
 * Per-`GPUDevice` runtime capability probes for WebGPU capabilities that are
 * enabled in core specifications without a dedicated `GPUFeatureName` flag
 * (`GPUTextureUsage.TRANSIENT_ATTACHMENT`, `snorm10-10-10-2` vertex attributes,
 * and unaligned block-compressed texture extents).
 *
 * Probing is opt-in: a context created with `probeRuntimeCapabilities: true`
 * runs it once, asynchronously, during initialization, via validation error
 * scopes, and the result then answers synchronous render-loop and
 * resource-creation queries in O(1) via a `WeakMap`. An unprobed device, or a
 * mock device without the probe's entry points, receives all-false defaults
 * without invoking `createTexture` or `createRenderPipeline`.
 *
 * @module WebGPUDeviceRuntimeCapabilities
 */

export interface WebGPUDeviceRuntimeCapabilities {
  readonly transientAttachment: boolean;
  readonly snorm1010102: boolean;
  readonly unalignedCompressedTextures: boolean;
  readonly textureComponentSwizzle: boolean;
}

export const DEFAULT_RUNTIME_CAPABILITIES: Readonly<WebGPUDeviceRuntimeCapabilities> =
  Object.freeze({
    transientAttachment: false,
    snorm1010102: false,
    unalignedCompressedTextures: false,
    textureComponentSwizzle: false,
  });

const _resolvedByDevice = new WeakMap<
  GPUDevice,
  Readonly<WebGPUDeviceRuntimeCapabilities>
>();
const _inFlightByDevice = new WeakMap<
  GPUDevice,
  Promise<Readonly<WebGPUDeviceRuntimeCapabilities>>
>();

const TRANSIENT_USAGE_BIT = 0x20;
const SNORM_10_10_10_2_FORMAT = "snorm10-10-10-2" as GPUVertexFormat;

export function getTransientAttachmentUsageBit(
  device: GPUDevice | null | undefined,
): number {
  if (!device || !getDeviceRuntimeCapabilities(device).transientAttachment) {
    return 0;
  }
  const constantValue =
    typeof GPUTextureUsage !== "undefined"
      ? (Reflect.get(GPUTextureUsage, "TRANSIENT_ATTACHMENT") as
          number | undefined)
      : undefined;
  return typeof constantValue === "number"
    ? constantValue
    : TRANSIENT_USAGE_BIT;
}

export function getDeviceRuntimeCapabilities(
  device: GPUDevice | null | undefined,
): Readonly<WebGPUDeviceRuntimeCapabilities> {
  if (!device) {
    return DEFAULT_RUNTIME_CAPABILITIES;
  }
  return _resolvedByDevice.get(device) ?? DEFAULT_RUNTIME_CAPABILITIES;
}

async function probeTransientAttachment(device: GPUDevice): Promise<boolean> {
  if (typeof GPUTextureUsage === "undefined") {
    return false;
  }
  const bit = Reflect.get(GPUTextureUsage, "TRANSIENT_ATTACHMENT") as
    number | undefined;
  if (typeof bit !== "number" || bit === 0) {
    return false;
  }
  device.pushErrorScope("validation");
  let tex: GPUTexture | null = null;
  let threw = false;
  try {
    tex = device.createTexture({
      label: "RuntimeCap_TransientProbe",
      size: [4, 4, 1],
      sampleCount: 4,
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | bit,
    });
  } catch {
    threw = true;
  } finally {
    try {
      tex?.destroy();
    } catch {
      // Ignore cleanup errors on rejected probe textures.
    }
  }
  const err = await device.popErrorScope();
  return !threw && err === null;
}

async function probeSnorm1010102(device: GPUDevice): Promise<boolean> {
  if (typeof device.createShaderModule !== "function") {
    return false;
  }
  device.pushErrorScope("validation");
  let threw = false;
  try {
    const module = device.createShaderModule({
      label: "RuntimeCap_Snorm1010102Probe",
      code: "@vertex fn vs(@location(0) v: vec4f) -> @builtin(position) vec4f { return v; }\n@fragment fn fs() -> @location(0) vec4f { return vec4f(1.0); }",
    });
    device.createRenderPipeline({
      label: "RuntimeCap_Snorm1010102Pipeline",
      layout: "auto",
      vertex: {
        module,
        entryPoint: "vs",
        buffers: [
          {
            arrayStride: 4,
            attributes: [
              {
                shaderLocation: 0,
                offset: 0,
                format: SNORM_10_10_10_2_FORMAT,
              },
            ],
          },
        ],
      },
      fragment: {
        module,
        entryPoint: "fs",
        targets: [{ format: "rgba8unorm" }],
      },
    });
  } catch {
    threw = true;
  }
  const err = await device.popErrorScope();
  return !threw && err === null;
}

async function probeUnalignedCompressedTextures(
  device: GPUDevice,
): Promise<boolean> {
  if (typeof GPUTextureUsage === "undefined") {
    return false;
  }
  let format: GPUTextureFormat | null = null;
  let blockBytes = 8;
  if (device.features?.has?.("texture-compression-bc")) {
    format = "bc1-rgba-unorm";
    blockBytes = 8;
  } else if (device.features?.has?.("texture-compression-etc2")) {
    format = "etc2-rgb8unorm";
    blockBytes = 8;
  } else if (device.features?.has?.("texture-compression-astc")) {
    format = "astc-4x4-unorm";
    blockBytes = 16;
  }
  if (!format) {
    return false;
  }
  device.pushErrorScope("validation");
  let tex: GPUTexture | null = null;
  let threw = false;
  try {
    tex = device.createTexture({
      label: "RuntimeCap_UnalignedCompressedProbe",
      size: [6, 6, 1],
      format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    if (typeof device.queue?.writeTexture === "function") {
      const bytesPerRow = 2 * blockBytes;
      device.queue.writeTexture(
        { texture: tex },
        new Uint8Array(bytesPerRow * 2),
        { bytesPerRow, rowsPerImage: 2 },
        { width: 8, height: 8, depthOrArrayLayers: 1 },
      );
    }
  } catch {
    threw = true;
  } finally {
    try {
      tex?.destroy();
    } catch {
      // Ignore cleanup errors on rejected probe textures.
    }
  }
  const err = await device.popErrorScope();
  return !threw && err === null;
}

async function probeTextureComponentSwizzle(
  device: GPUDevice,
): Promise<boolean> {
  if (!device.features?.has?.("texture-component-swizzle")) {
    return false;
  }
  if (typeof GPUTextureUsage === "undefined") {
    return true;
  }
  device.pushErrorScope("validation");
  let tex: GPUTexture | null = null;
  let threw = false;
  try {
    tex = device.createTexture({
      label: "RuntimeCap_SwizzleProbe",
      size: [2, 2, 1],
      format: "r8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    tex.createView({ swizzle: "r111" } as GPUTextureViewDescriptor);
  } catch {
    threw = true;
  } finally {
    try {
      tex?.destroy();
    } catch {
      // Ignore cleanup errors on rejected swizzle probes.
    }
  }
  const err = await device.popErrorScope();
  return !threw && err === null;
}

/**
 * Starts the runtime capability probe only when it is requested. Returns
 * `undefined` when it is not, so the caller has nothing to wait for and the
 * device receives no probe resources.
 */
export function probeRuntimeCapabilitiesIfRequested(
  device: GPUDevice | null | undefined,
  requested: boolean | undefined,
): Promise<Readonly<WebGPUDeviceRuntimeCapabilities>> | undefined {
  if (requested !== true) {
    return undefined;
  }
  return probeDeviceRuntimeCapabilities(device);
}

export function setDeviceRuntimeCapabilitiesForTest(
  device: GPUDevice,
  caps: Partial<WebGPUDeviceRuntimeCapabilities> | null,
): void {
  if (caps === null) {
    _resolvedByDevice.delete(device);
    _inFlightByDevice.delete(device);
    return;
  }
  _resolvedByDevice.set(
    device,
    Object.freeze({
      transientAttachment: Boolean(caps.transientAttachment),
      snorm1010102: Boolean(caps.snorm1010102),
      unalignedCompressedTextures: Boolean(caps.unalignedCompressedTextures),
      textureComponentSwizzle: Boolean(caps.textureComponentSwizzle),
    }),
  );
}

export function probeDeviceRuntimeCapabilities(
  device: GPUDevice | null | undefined,
): Promise<Readonly<WebGPUDeviceRuntimeCapabilities>> {
  if (!device) {
    return Promise.resolve(DEFAULT_RUNTIME_CAPABILITIES);
  }
  const cached = _resolvedByDevice.get(device);
  if (cached) {
    return Promise.resolve(cached);
  }
  const pending = _inFlightByDevice.get(device);
  if (pending) {
    return pending;
  }
  if (
    typeof device.pushErrorScope !== "function" ||
    typeof device.popErrorScope !== "function" ||
    typeof device.createTexture !== "function" ||
    typeof device.createRenderPipeline !== "function"
  ) {
    _resolvedByDevice.set(device, DEFAULT_RUNTIME_CAPABILITIES);
    return Promise.resolve(DEFAULT_RUNTIME_CAPABILITIES);
  }

  const run = (async (): Promise<Readonly<WebGPUDeviceRuntimeCapabilities>> => {
    try {
      // Run validation error scopes strictly sequentially because
      // `pushErrorScope` / `popErrorScope` share a per-device LIFO stack.
      const transientAttachment = await probeTransientAttachment(device);
      const snorm1010102 = await probeSnorm1010102(device);
      const unalignedCompressedTextures =
        await probeUnalignedCompressedTextures(device);
      const textureComponentSwizzle =
        await probeTextureComponentSwizzle(device);
      const resolved = Object.freeze({
        transientAttachment,
        snorm1010102,
        unalignedCompressedTextures,
        textureComponentSwizzle,
      });
      _resolvedByDevice.set(device, resolved);
      return resolved;
    } catch {
      _resolvedByDevice.set(device, DEFAULT_RUNTIME_CAPABILITIES);
      return DEFAULT_RUNTIME_CAPABILITIES;
    } finally {
      _inFlightByDevice.delete(device);
    }
  })();

  _inFlightByDevice.set(device, run);
  return run;
}
