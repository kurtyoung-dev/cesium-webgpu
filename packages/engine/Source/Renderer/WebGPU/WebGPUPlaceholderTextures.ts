/// <reference types="@webgpu/types" />
/**
 * Shared 1x1 fallback texture creation utilities for WebGPU bind groups.
 *
 * @module WebGPUPlaceholderTextures
 */

/**
 * Creates an immutable 1x1 texture populated with `bytes` and returns both
 * the `GPUTexture` and its default `GPUTextureView`.
 */
export function create1x1Texture(
  device: GPUDevice,
  label: string,
  format: GPUTextureFormat,
  bytes: Uint8Array,
): { texture: GPUTexture; view: GPUTextureView } {
  const texture = device.createTexture({
    label,
    size: [1, 1],
    format,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture(
    { texture },
    bytes.buffer as ArrayBuffer,
    { bytesPerRow: bytes.byteLength },
    [1, 1],
  );
  return { texture, view: texture.createView() };
}
