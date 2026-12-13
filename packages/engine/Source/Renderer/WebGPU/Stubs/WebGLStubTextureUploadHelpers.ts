/// <reference types="@webgpu/types" />
/**
 * Upload, compressed-format validation, and mipmap-dispatch helpers for
 * `WebGLStubTexture`.
 *
 * @module WebGLStubTextureUploadHelpers
 */

import { getDeviceRuntimeCapabilities } from "../WebGPUDeviceRuntimeCapabilities.js";
import { intrinsicVideoSize } from "../WebGPUImageUpload.js";
import { bytesPerTexel } from "../WebGLStateConverters.js";
import {
  describeTraceTexture,
  recordStubTextureTrace,
} from "./WebGLStubTextureTrace.js";
import type {
  LogUsageFn,
  StubGPUTexture,
  StubTextureWrapper,
  WebGLStubState,
} from "./WebGLStubTypes.js";

/**
 * Union of pixel source types accepted by `texImage2D` and `texSubImage2D`.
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

export interface TextureAllocation {
  width: number;
  height: number;
  format: GPUTextureFormat;
  mipLevelCount: number;
  depthOrArrayLayers: number;
}

export interface DeferredByteUpload {
  bytes: Uint8Array;
  bytesPerRow: number;
  rowsPerImage: number;
  width: number;
  height: number;
  layer: number;
  level: number;
}

export interface StubSamplerDesc {
  magFilter: GPUFilterMode;
  minFilter: GPUFilterMode;
  mipmapFilter: GPUMipmapFilterMode;
  addressModeU: GPUAddressMode;
  addressModeV: GPUAddressMode;
  addressModeW: GPUAddressMode;
  wantsMipmaps: boolean;
}

export interface StubTexture extends StubTextureWrapper {
  _isPlaceholder: boolean;
  _samplerDesc?: StubSamplerDesc;
  _isCubeMap?: boolean;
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

const GL_TEXTURE_CUBE_MAP_POSITIVE_X = 0x8515;
const GL_TEXTURE_CUBE_MAP_NEGATIVE_Z = 0x851a;

export function getCompressedTextureFormat(
  internalformat: number,
): GPUTextureFormat | null {
  switch (internalformat) {
    case 0x83f0:
    case 0x83f1:
      return "bc1-rgba-unorm";
    case 0x83f2:
      return "bc2-rgba-unorm";
    case 0x83f3:
      return "bc3-rgba-unorm";
    case 0x8e8c:
      return "bc7-rgba-unorm";
    case 0x8e8d:
      return "bc7-rgba-unorm-srgb";
    case 0x93b0:
      return "astc-4x4-unorm";
    case 0x9274:
      return "etc2-rgb8unorm";
    case 0x9278:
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
): {
  bytesPerRow: number;
  rowsPerImage: number;
  copyWidth: number;
  copyHeight: number;
} {
  const blockColumns = Math.ceil(width / 4);
  const blockRows = Math.ceil(height / 4);
  return {
    bytesPerRow: blockColumns * compressedBlockBytes(format),
    rowsPerImage: blockRows,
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

export function createPendingSamplerDesc(): StubSamplerDesc {
  return {
    magFilter: "linear",
    minFilter: "linear",
    mipmapFilter: "linear",
    addressModeU: "clamp-to-edge",
    addressModeV: "clamp-to-edge",
    addressModeW: "clamp-to-edge",
    wantsMipmaps: true,
  };
}

export function mipLevelsFor(width: number, height: number): number {
  return Math.floor(Math.log2(Math.max(width, height))) + 1;
}

export function buildSampler(
  device: GPUDevice,
  desc: StubSamplerDesc | undefined,
): GPUSampler {
  const effective = desc ?? createPendingSamplerDesc();
  return device.createSampler({
    label: "GLStub_Sampler",
    magFilter: effective.magFilter,
    minFilter: effective.minFilter,
    mipmapFilter: effective.mipmapFilter,
    addressModeU: effective.addressModeU,
    addressModeV: effective.addressModeV,
    addressModeW: effective.addressModeW,
  });
}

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

export function uploadTexImage2DImmediate(
  state: WebGLStubState,
  logUsage: LogUsageFn,
  tex: StubGPUTexture,
  level: number,
  width: number,
  height: number,
  gpuFormat: GPUTextureFormat,
  originZ: number,
  pixels: TexImagePixelSource,
): void {
  if (!state.device) {
    return;
  }
  if (isExternalImageSource(pixels)) {
    try {
      state.device.queue.copyExternalImageToTexture(
        {
          source: pixels as ImageBitmap,
          flipY: state.pixelStore.unpackFlipY,
        },
        {
          texture: tex.texture,
          mipLevel: level,
          origin: { x: 0, y: 0, z: originZ },
          premultipliedAlpha: state.pixelStore.unpackPremultiplyAlpha,
        },
        { width, height, depthOrArrayLayers: 1 },
      );
      //>>includeStart('debug', pragmas.debug);
      recordStubTextureTrace("texImage2D.external", {
        source: pixels.constructor?.name,
        width,
        height,
        destination: describeTraceTexture(tex.texture),
      });
      //>>includeEnd('debug');
    } catch (err) {
      //>>includeStart('debug', pragmas.debug);
      recordStubTextureTrace("texImage2D.externalFailed", {
        source: pixels.constructor?.name,
        message: (err as Error).message,
      });
      //>>includeEnd('debug');
      logUsage(
        "texImage2D",
        `copyExternalImageToTexture failed: ${(err as Error).message}`,
      );
    }
    return;
  }

  const bpt = bytesPerTexel(gpuFormat);
  const bytesPerRow = width * bpt;
  let data: Uint8Array;
  if (pixels instanceof Uint8Array) {
    data = pixels;
  } else if (pixels instanceof ArrayBuffer) {
    data = new Uint8Array(pixels);
  } else if (ArrayBuffer.isView(pixels)) {
    data = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  } else {
    return;
  }

  if (state.pixelStore.unpackFlipY) {
    data = flipYBuffer(height, bytesPerRow, data);
  }

  let copyW = width;
  let copyH = height;
  if (level > 0) {
    const mipW = Math.max(1, tex.width >> level);
    const mipH = Math.max(1, tex.height >> level);
    if (copyW > mipW) {
      copyW = mipW;
    }
    if (copyH > mipH) {
      copyH = mipH;
    }
  }

  state.device.queue.writeTexture(
    {
      texture: tex.texture,
      mipLevel: level,
      origin: { x: 0, y: 0, z: originZ },
    },
    data as BufferSource,
    { bytesPerRow, rowsPerImage: height },
    { width: copyW, height: copyH, depthOrArrayLayers: 1 },
  );
}

export function executeTexSubImage2D(
  state: WebGLStubState,
  logUsage: LogUsageFn,
  target: number,
  level: number,
  xoffset: number,
  yoffset: number,
  widthOrFormat: number,
  heightOrType: number,
  formatOrSource: number | TexImagePixelSource,
  typeArg?: number,
  pixelsArg?: ArrayBufferView | null,
): void {
  const binding = state.textureBindings.get(state.activeTextureUnit);
  const wrapper = binding?.texture as StubTexture | undefined;
  if (!wrapper || !state.device) {
    return;
  }
  const tex = wrapper._webgpuTexture;
  if (!tex) {
    //>>includeStart('debug', pragmas.debug);
    recordStubTextureTrace("texSubImage2D.noNativeTexture", {
      source: (formatOrSource as object | null)?.constructor?.name,
    });
    //>>includeEnd('debug');
    return;
  }

  const faceLayer = cubeFaceLayerForTarget(target);
  const originZ = faceLayer ?? 0;

  const isNineArg = typeof typeArg === "number";
  let width: number;
  let height: number;
  let pixels: TexImagePixelSource | ArrayBufferView | null;
  if (isNineArg) {
    width = widthOrFormat;
    height = heightOrType;
    pixels = pixelsArg ?? null;
  } else {
    const src = formatOrSource as TexImagePixelSource;
    if (!src) {
      return;
    }
    const sized = src as {
      width?: number;
      height?: number;
      videoWidth?: number;
      videoHeight?: number;
    };
    const video = intrinsicVideoSize(sized);
    width = video ? video.width : (sized.width ?? 0);
    height = video ? video.height : (sized.height ?? 0);
    pixels = src;
    //>>includeStart('debug', pragmas.debug);
    if (video) {
      recordStubTextureTrace("texSubImage2D.video", {
        width,
        height,
        elementWidth: sized.width,
        elementHeight: sized.height,
        destination: describeTraceTexture(tex.texture),
      });
    }
    //>>includeEnd('debug');
  }

  if (!pixels || width <= 0 || height <= 0) {
    //>>includeStart('debug', pragmas.debug);
    recordStubTextureTrace("texSubImage2D.zeroSize", { width, height });
    //>>includeEnd('debug');
    return;
  }

  let copyW = width;
  let copyH = height;
  if (level > 0) {
    const mipW = Math.max(1, tex.width >> level);
    const mipH = Math.max(1, tex.height >> level);
    if (xoffset + copyW > mipW) {
      copyW = Math.max(0, mipW - xoffset);
    }
    if (yoffset + copyH > mipH) {
      copyH = Math.max(0, mipH - yoffset);
    }
    if (copyW <= 0 || copyH <= 0) {
      return;
    }
  }

  if (isExternalImageSource(pixels)) {
    try {
      state.device.queue.copyExternalImageToTexture(
        {
          source: pixels as ImageBitmap,
          flipY: state.pixelStore.unpackFlipY,
        },
        {
          texture: tex.texture,
          mipLevel: level,
          origin: { x: xoffset, y: yoffset, z: originZ },
          premultipliedAlpha: state.pixelStore.unpackPremultiplyAlpha,
        },
        { width: copyW, height: copyH, depthOrArrayLayers: 1 },
      );
      //>>includeStart('debug', pragmas.debug);
      recordStubTextureTrace("texSubImage2D.external", {
        source: pixels.constructor?.name,
        origin: { x: xoffset, y: yoffset },
        width: copyW,
        height: copyH,
        destination: describeTraceTexture(tex.texture),
      });
      //>>includeEnd('debug');
    } catch (err) {
      //>>includeStart('debug', pragmas.debug);
      recordStubTextureTrace("texSubImage2D.externalFailed", {
        source: pixels.constructor?.name,
        message: (err as Error).message,
      });
      //>>includeEnd('debug');
      logUsage(
        "texSubImage2D",
        `copyExternalImageToTexture failed: ${(err as Error).message}`,
      );
    }
    return;
  }

  const view = pixels as ArrayBufferView;
  const bpt = bytesPerTexel(tex.format);
  const bytesPerRow = width * bpt;
  const rawBuffer =
    view.buffer instanceof ArrayBuffer
      ? view.buffer
      : new Uint8Array(view.buffer).buffer;
  let data = new Uint8Array(
    rawBuffer,
    view.byteOffset ?? 0,
    view.byteLength ?? 0,
  );
  if (state.pixelStore.unpackFlipY) {
    data = flipYBuffer(height, bytesPerRow, data);
  }
  //>>includeStart('debug', pragmas.debug);
  recordStubTextureTrace("texSubImage2D.bytes", {
    source: (pixels as object).constructor?.name,
    origin: { x: xoffset, y: yoffset },
    width: copyW,
    height: copyH,
    byteLength: data.byteLength,
    destination: describeTraceTexture(tex.texture),
  });
  //>>includeEnd('debug');
  state.device.queue.writeTexture(
    {
      texture: tex.texture,
      mipLevel: level,
      origin: { x: xoffset, y: yoffset, z: originZ },
    },
    data as BufferSource,
    { bytesPerRow, rowsPerImage: height },
    { width: copyW, height: copyH, depthOrArrayLayers: 1 },
  );
}

export function executeCompressedTexImage2D(
  state: WebGLStubState,
  logUsage: LogUsageFn,
  allocateBase: (
    wrapper: StubTexture,
    width: number,
    height: number,
    format: GPUTextureFormat,
  ) => void,
  target: number,
  level: number,
  internalformat: number,
  width: number,
  height: number,
  data: ArrayBufferView,
): void {
  const binding = state.textureBindings.get(state.activeTextureUnit);
  const wrapper = binding?.texture as StubTexture | undefined;
  if (!wrapper || !state.device) {
    return;
  }
  const gpuFormat = getCompressedTextureFormat(internalformat);
  if (!gpuFormat) {
    logUsage(
      "compressedTexImage2D",
      `unsupported compressed internal format 0x${internalformat.toString(16)}`,
    );
    return;
  }
  const requiredFeature = compressedTextureFeature(gpuFormat);
  if (!requiredFeature || !state.device.features.has(requiredFeature)) {
    logUsage(
      "compressedTexImage2D",
      `compressed format ${gpuFormat} requires ${requiredFeature ?? "an unsupported feature"}`,
    );
    return;
  }
  const allowUnalignedMip0 = getDeviceRuntimeCapabilities(
    state.device,
  ).unalignedCompressedTextures;
  if (
    width <= 0 ||
    height <= 0 ||
    (level === 0 &&
      !allowUnalignedMip0 &&
      (width % 4 !== 0 || height % 4 !== 0))
  ) {
    logUsage(
      "compressedTexImage2D",
      level === 0
        ? `compressed base dimensions ${width}x${height} must be positive 4x4-block multiples`
        : `compressed mip dimensions ${width}x${height} must be positive`,
    );
    return;
  }
  const requestedLayout = compressedCopyLayout(width, height, gpuFormat);
  if (
    data.byteLength <
    requestedLayout.bytesPerRow * requestedLayout.rowsPerImage
  ) {
    logUsage(
      "compressedTexImage2D",
      `compressed source is ${data.byteLength} bytes; ${requestedLayout.bytesPerRow * requestedLayout.rowsPerImage} required`,
    );
    return;
  }
  const cubeFace = cubeFaceLayerForTarget(target);
  if (cubeFace !== null) {
    wrapper._isCubeMap = true;
  }
  if (level === 0) {
    allocateBase(wrapper, width, height, gpuFormat);
  }
  const tex = wrapper._webgpuTexture;
  if (!tex || level < 0 || level >= tex.mipLevelCount) {
    return;
  }
  if (tex.format !== gpuFormat) {
    logUsage(
      "compressedTexImage2D",
      `compressed format ${gpuFormat} does not match allocated ${tex.format}`,
    );
    return;
  }
  const mipWidth = Math.max(1, tex.width >> level);
  const mipHeight = Math.max(1, tex.height >> level);
  if (width !== mipWidth || height !== mipHeight) {
    logUsage(
      "compressedTexImage2D",
      `compressed mip ${level} must be ${mipWidth}x${mipHeight}, received ${width}x${height}`,
    );
    return;
  }
  const { bytesPerRow, rowsPerImage, copyWidth, copyHeight } =
    compressedCopyLayout(width, height, gpuFormat);
  state.device.queue.writeTexture(
    {
      texture: tex.texture,
      mipLevel: level,
      origin: { x: 0, y: 0, z: cubeFace ?? 0 },
    },
    data as BufferSource,
    { bytesPerRow, rowsPerImage },
    { width: copyWidth, height: copyHeight, depthOrArrayLayers: 1 },
  );
}

export function executeCompressedTexSubImage2D(
  state: WebGLStubState,
  logUsage: LogUsageFn,
  target: number,
  level: number,
  xoffset: number,
  yoffset: number,
  width: number,
  height: number,
  format: number,
  data: ArrayBufferView,
): void {
  const binding = state.textureBindings.get(state.activeTextureUnit);
  const wrapper = binding?.texture as StubTexture | undefined;
  if (!wrapper || !state.device) {
    return;
  }
  const tex = wrapper._webgpuTexture;
  if (!tex || level < 0 || level >= tex.mipLevelCount) {
    return;
  }
  const gpuFormat = getCompressedTextureFormat(format);
  if (!gpuFormat || gpuFormat !== tex.format) {
    logUsage(
      "compressedTexSubImage2D",
      `compressed subimage format does not match allocated ${tex.format}`,
    );
    return;
  }
  const mipWidth = Math.max(1, tex.width >> level);
  const mipHeight = Math.max(1, tex.height >> level);
  if (xoffset < 0 || yoffset < 0 || xoffset % 4 !== 0 || yoffset % 4 !== 0) {
    logUsage(
      "compressedTexSubImage2D",
      `compressed origin (${xoffset}, ${yoffset}) must be non-negative and 4x4-block aligned`,
    );
    return;
  }
  if (
    width <= 0 ||
    height <= 0 ||
    xoffset + width > mipWidth ||
    yoffset + height > mipHeight ||
    (width % 4 !== 0 && xoffset + width !== mipWidth) ||
    (height % 4 !== 0 && yoffset + height !== mipHeight)
  ) {
    logUsage(
      "compressedTexSubImage2D",
      `compressed region ${width}x${height} at (${xoffset}, ${yoffset}) is outside or not block-complete for mip ${mipWidth}x${mipHeight}`,
    );
    return;
  }
  const cubeFace = cubeFaceLayerForTarget(target);
  const { bytesPerRow, rowsPerImage, copyWidth, copyHeight } =
    compressedCopyLayout(width, height, tex.format);
  if (data.byteLength < bytesPerRow * rowsPerImage) {
    logUsage(
      "compressedTexSubImage2D",
      `compressed source is ${data.byteLength} bytes; ${bytesPerRow * rowsPerImage} required`,
    );
    return;
  }
  state.device.queue.writeTexture(
    {
      texture: tex.texture,
      mipLevel: level,
      origin: { x: xoffset, y: yoffset, z: cubeFace ?? 0 },
    },
    data as BufferSource,
    { bytesPerRow, rowsPerImage },
    { width: copyWidth, height: copyHeight, depthOrArrayLayers: 1 },
  );
}

export function executeGenerateMipmap(
  state: WebGLStubState,
  logUsage: LogUsageFn,
  commandEncodedBaseCopies: WeakMap<GPUTexture, GPUCommandEncoder>,
  mipOptionsFor: (realization: StubGPUTexture) => {
    dimension: "cube" | "2d";
    baseArrayLayer: number;
    arrayLayerCount: number;
  },
  enqueueMipGenerationFn: (realization: StubGPUTexture) => boolean,
): void {
  const binding = state.textureBindings.get(state.activeTextureUnit);
  const wrapper = binding?.texture as StubTexture | undefined;
  if (!wrapper || !state.device) {
    logUsage("generateMipmap", "no bound texture with allocated GPU resource");
    return;
  }
  const tex = wrapper._webgpuTexture;
  if (!tex) {
    logUsage("generateMipmap", "no bound texture with allocated GPU resource");
    return;
  }
  if (isCompressedTextureFormat(tex.format)) {
    logUsage(
      "generateMipmap",
      "compressed textures require an authored mip chain",
    );
    return;
  }
  if (tex.mipLevelCount <= 1) {
    return;
  }
  const dependencyEncoder = commandEncodedBaseCopies.get(tex.texture);
  if (dependencyEncoder === state.currentCommandEncoder) {
    const accepted = state.encodeMipGenerationInCurrentEncoder(
      tex.texture,
      tex.format,
      tex.mipLevelCount,
      mipOptionsFor(tex),
    );
    if (accepted) {
      commandEncodedBaseCopies.delete(tex.texture);
    } else {
      logUsage(
        "generateMipmap",
        "could not encode mips after the current-encoder base-level copy",
      );
    }
    return;
  }
  if (dependencyEncoder) {
    commandEncodedBaseCopies.delete(tex.texture);
  }
  if (!enqueueMipGenerationFn(tex)) {
    logUsage(
      "generateMipmap",
      `frame-owned mip generation rejected format ${tex.format}`,
    );
  }
}

/**
 * Returns the sRGB view-format twin for an uncompressed/block-compressed UNORM
 * GPU texture format, or `undefined` when no sRGB sibling exists.
 */
export function srgbViewFormatFor(
  format: GPUTextureFormat,
): GPUTextureFormat | undefined {
  switch (format) {
    case "rgba8unorm":
      return "rgba8unorm-srgb";
    case "bgra8unorm":
      return "bgra8unorm-srgb";
    case "bc1-rgba-unorm":
      return "bc1-rgba-unorm-srgb";
    case "bc2-rgba-unorm":
      return "bc2-rgba-unorm-srgb";
    case "bc3-rgba-unorm":
      return "bc3-rgba-unorm-srgb";
    case "bc7-rgba-unorm":
      return "bc7-rgba-unorm-srgb";
    case "etc2-rgb8unorm":
      return "etc2-rgb8unorm-srgb";
    case "etc2-rgb8a1unorm":
      return "etc2-rgb8a1unorm-srgb";
    case "etc2-rgba8unorm":
      return "etc2-rgba8unorm-srgb";
    default:
      if (/^astc-\d+x\d+-unorm$/.test(format)) {
        return `${format}-srgb` as GPUTextureFormat;
      }
      return undefined;
  }
}
