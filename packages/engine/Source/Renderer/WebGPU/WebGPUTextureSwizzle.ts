/// <reference types="@webgpu/types" />
/**
 * Hardware `texture-component-swizzle` helper (`Wave 14A`).
 *
 * Uses `GPUTextureViewDescriptor.swizzle` only when the `GPUDevice` passed the
 * runtime capability probe or exposes the `"texture-component-swizzle"`
 * feature, omitting `swizzle` transparently on fallback devices so unprobed or
 * core-only browsers never fail view creation.
 *
 * @module WebGPUTextureSwizzle
 */

import { getDeviceRuntimeCapabilities } from "./WebGPUDeviceRuntimeCapabilities.js";

export type TextureSwizzleSpec = string;

export interface SwizzledViewOptions extends GPUTextureViewDescriptor {
  swizzle?: TextureSwizzleSpec;
}

export function supportsTextureComponentSwizzle(
  device: GPUDevice | null | undefined,
): boolean {
  if (!device) {
    return false;
  }
  return (
    Boolean(device.features?.has?.("texture-component-swizzle")) ||
    getDeviceRuntimeCapabilities(device).textureComponentSwizzle
  );
}

export function createSwizzledTextureView(
  device: GPUDevice | null | undefined,
  texture: GPUTexture,
  descriptor: GPUTextureViewDescriptor | undefined,
  swizzle: TextureSwizzleSpec,
): GPUTextureView {
  const baseDesc: GPUTextureViewDescriptor = descriptor
    ? { ...descriptor }
    : {};
  if (supportsTextureComponentSwizzle(device) && swizzle.length === 4) {
    (baseDesc as SwizzledViewOptions).swizzle = swizzle;
  }
  return texture.createView(baseDesc);
}

export function buildLuminanceSwizzleView(
  device: GPUDevice | null | undefined,
  texture: GPUTexture,
  descriptor?: GPUTextureViewDescriptor,
): GPUTextureView {
  return createSwizzledTextureView(device, texture, descriptor, "rrr1");
}

export function buildRedMaskSwizzleView(
  device: GPUDevice | null | undefined,
  texture: GPUTexture,
  descriptor?: GPUTextureViewDescriptor,
): GPUTextureView {
  return createSwizzledTextureView(device, texture, descriptor, "r001");
}
