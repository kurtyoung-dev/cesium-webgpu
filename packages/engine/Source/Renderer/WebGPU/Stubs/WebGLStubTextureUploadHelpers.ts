/// <reference types="@webgpu/types" />
/**
 * Pixel-source, allocation and sampler types and the compressed-format,
 * sampler and row-flip helpers of `WebGLStubTexture`.
 *
 * @module WebGLStubTextureUploadHelpers
 */

import type { StubGPUTexture, StubTextureWrapper } from "./WebGLStubTypes.js";

/**
 * Union of pixel source types that can be passed to `texImage2D` /
 * `texSubImage2D`.  Covers raw byte views, image elements, canvas,
 * video, and ImageBitmap.
 */
export type TexImagePixelSource =
  | ArrayBufferView
  | ArrayBuffer
  | ImageBitmap
  | HTMLImageElement
  | HTMLCanvasElement
  | HTMLVideoElement
  | OffscreenCanvas
  | ImageData;

/**
 * Internal wrapper for a stub-managed texture. Holds both the pending
 * sampler/filter state set via `texParameteri` and (once allocated) the
 * real GPU resources.
 */
export interface TextureAllocation {
  width: number;
  height: number;
  format: GPUTextureFormat;
  mipLevelCount: number;
  depthOrArrayLayers: number;
}

/** Level-0 raw bytes a deferred handle holds until its first native read. */
export interface DeferredByteUpload {
  bytes: Uint8Array;
  bytesPerRow: number;
  rowsPerImage: number;
  width: number;
  height: number;
  layer: number;
  level: number;
}

export interface StubTexture extends StubTextureWrapper {
  _isPlaceholder: boolean;
  // Pending sampler descriptor — fields are populated as texParameteri
  // calls come in. Used to build the GPUSampler when the texture is first
  // uploaded. Optional because StubTextureWrapper (from which StubTexture
  // is assigned) declares it as optional.
  _samplerDesc?: {
    magFilter: GPUFilterMode;
    minFilter: GPUFilterMode;
    mipmapFilter: GPUMipmapFilterMode;
    addressModeU: GPUAddressMode;
    addressModeV: GPUAddressMode;
    addressModeW: GPUAddressMode;
    // Tracks whether the caller asked for mipmap-aware min filter. Used to
    // decide whether to allocate a full mip chain on first upload.
    wantsMipmaps: boolean;
  };
  // Cubemap flag — set the first time `bindTexture` sees `TEXTURE_CUBE_MAP`
  // (or `texImage2D` sees a `TEXTURE_CUBE_MAP_POSITIVE_*` / NEGATIVE_*
  // face target). Drives `ensureTextureAllocated` to allocate a 6-layer
  // texture with a cube view and routes face uploads into the matching
  // layer index. This is what the `SpecularEnvironmentCubeMap` path (KTX2
  // PBR environment loading) needs: without it, every cube-face upload
  // overwrites a single 2D layer, leaving
  // `model._imageBasedLighting._webgpuSpecularView` either undefined or
  // wrong, which renders every PBR demo with explicit IBL very dim
  // on WebGPU.
  _isCubeMap?: boolean;
  // Allocated GPU resources — null until first texImage2D.
  readonly _webgpuTexture: StubGPUTexture | null;
  _getWebGPUTextureForDevice(
    device: GPUDevice,
    resourceGeneration: number,
  ): StubGPUTexture | null;
  _commitWebGPUTexture(
    device: GPUDevice,
    resourceGeneration: number,
    realization: StubGPUTexture,
  ): void;
  _setAllocation(allocation: TextureAllocation): void;
  _getAllocation(): TextureAllocation | null;
  _invalidateNative(): void;
  _destroyLogical(): void;
  _destroyed: boolean;
  _getDiagnostics(): {
    liveTexture: boolean;
  };
  destroy?(): void;
}

// WebGL cube-face target enums, mapping to WebGPU array layer index.
const GL_TEXTURE_CUBE_MAP_POSITIVE_X = 0x8515;
// Each subsequent face is +1: NEGATIVE_X = 0x8516, POSITIVE_Y = 0x8517,
// NEGATIVE_Y = 0x8518, POSITIVE_Z = 0x8519, NEGATIVE_Z = 0x851a.
const GL_TEXTURE_CUBE_MAP_NEGATIVE_Z = 0x851a;

export function getCompressedTextureFormat(
  internalformat: number,
): GPUTextureFormat | null {
  switch (internalformat) {
    case 0x83f0: // COMPRESSED_RGB_S3TC_DXT1_EXT
    case 0x83f1: // COMPRESSED_RGBA_S3TC_DXT1_EXT
      return "bc1-rgba-unorm";
    case 0x83f2: // COMPRESSED_RGBA_S3TC_DXT3_EXT
      return "bc2-rgba-unorm";
    case 0x83f3: // COMPRESSED_RGBA_S3TC_DXT5_EXT
      return "bc3-rgba-unorm";
    case 0x8e8c: // COMPRESSED_RGBA_BPTC_UNORM
      return "bc7-rgba-unorm";
    case 0x8e8d: // COMPRESSED_SRGB_ALPHA_BPTC_UNORM
      return "bc7-rgba-unorm-srgb";
    case 0x93b0: // COMPRESSED_RGBA_ASTC_4x4_WEBGL
      return "astc-4x4-unorm";
    case 0x9274: // COMPRESSED_RGB8_ETC2
      return "etc2-rgb8unorm";
    case 0x9278: // COMPRESSED_RGBA8_ETC2_EAC
      return "etc2-rgba8unorm";
    default:
      return null;
  }
}

export function compressedBlockBytes(format: GPUTextureFormat): number {
  return format === "bc1-rgba-unorm" || format === "etc2-rgb8unorm" ? 8 : 16;
}

export function compressedCopyLayout(
  width: number,
  height: number,
  format: GPUTextureFormat,
) {
  const blockColumns = Math.ceil(width / 4);
  const blockRows = Math.ceil(height / 4);
  return {
    bytesPerRow: blockColumns * compressedBlockBytes(format),
    // WebGPU expresses rowsPerImage for compressed copies in block rows.
    rowsPerImage: blockRows,
    // Tail mips still occupy one physical compression block. The copy extent
    // addresses that padded storage, not only the 1x1/2x2 logical texels.
    copyWidth: blockColumns * 4,
    copyHeight: blockRows * 4,
  };
}

export function isCompressedTextureFormat(format: GPUTextureFormat): boolean {
  return (
    format.startsWith("bc") ||
    format.startsWith("astc-") ||
    format.startsWith("etc2-")
  );
}

export function compressedTextureFeature(
  format: GPUTextureFormat,
): GPUFeatureName | null {
  if (format.startsWith("bc")) {
    return "texture-compression-bc";
  }
  if (format.startsWith("astc-")) {
    return "texture-compression-astc";
  }
  if (format.startsWith("etc2-")) {
    return "texture-compression-etc2";
  }
  return null;
}

export function cubeFaceLayerForTarget(target: number): number | null {
  if (
    target >= GL_TEXTURE_CUBE_MAP_POSITIVE_X &&
    target <= GL_TEXTURE_CUBE_MAP_NEGATIVE_Z
  ) {
    return target - GL_TEXTURE_CUBE_MAP_POSITIVE_X;
  }
  return null;
}

export function createPendingSamplerDesc() {
  return {
    magFilter: "linear" as GPUFilterMode,
    minFilter: "linear" as GPUFilterMode,
    mipmapFilter: "linear" as GPUMipmapFilterMode,
    addressModeU: "clamp-to-edge" as GPUAddressMode,
    addressModeV: "clamp-to-edge" as GPUAddressMode,
    addressModeW: "clamp-to-edge" as GPUAddressMode,
    // Default to wantsMipmaps = true so the WebGL convention of "always
    // allocate a mip chain" is preserved on textures that never call
    // texParameteri (CesiumJS does this).
    wantsMipmaps: true,
  };
}

/** Returns the maximum mip level count for a (width, height) texture. */
export function mipLevelsFor(width: number, height: number): number {
  return Math.floor(Math.log2(Math.max(width, height))) + 1;
}

/**
 * Build a `GPUSampler` from a wrapper's pending descriptor. Called once
 * per texture, the first time `texImage2D` allocates the GPU texture.
 */
export function buildSampler(
  device: GPUDevice,
  desc: StubTexture["_samplerDesc"],
): GPUSampler {
  return device.createSampler({
    label: "GLStub_Sampler",
    magFilter: desc.magFilter,
    minFilter: desc.minFilter,
    mipmapFilter: desc.mipmapFilter,
    addressModeU: desc.addressModeU,
    addressModeV: desc.addressModeV,
    addressModeW: desc.addressModeW,
  });
}

/**
 * Flip a row-major RGBA byte array vertically in-place. Called when
 * `UNPACK_FLIP_Y_WEBGL` is set on the stub state — WebGPU has no
 * equivalent unpack flag, so the stub does the row reversal manually
 * before forwarding the data to `queue.writeTexture()`.
 *
 * @param rows  Number of rows
 * @param bytesPerRow  Stride in bytes
 * @param src  Source data (will NOT be mutated)
 * @returns  A new ArrayBuffer with rows reversed
 */
export function flipYBuffer(
  rows: number,
  bytesPerRow: number,
  src: Uint8Array,
): Uint8Array {
  const out = new Uint8Array(src.length);
  for (let y = 0; y < rows; y++) {
    const srcStart = y * bytesPerRow;
    const dstStart = (rows - 1 - y) * bytesPerRow;
    out.set(src.subarray(srcStart, srcStart + bytesPerRow), dstStart);
  }
  return out;
}

/**
 * Decide whether `pixels` is an HTMLImage/HTMLCanvas/HTMLVideo/ImageBitmap-like
 * object — these go through `copyExternalImageToTexture` rather than
 * `writeTexture`, which expects raw bytes.
 */
export function isExternalImageSource(
  pixels: TexImagePixelSource | null | undefined,
): boolean {
  if (!pixels) {
    return false;
  }
  if (typeof ImageBitmap !== "undefined" && pixels instanceof ImageBitmap) {
    return true;
  }
  if (
    typeof HTMLImageElement !== "undefined" &&
    pixels instanceof HTMLImageElement
  ) {
    return true;
  }
  if (
    typeof HTMLCanvasElement !== "undefined" &&
    pixels instanceof HTMLCanvasElement
  ) {
    return true;
  }
  if (
    typeof HTMLVideoElement !== "undefined" &&
    pixels instanceof HTMLVideoElement
  ) {
    return true;
  }
  if (
    typeof OffscreenCanvas !== "undefined" &&
    pixels instanceof OffscreenCanvas
  ) {
    return true;
  }
  return false;
}
