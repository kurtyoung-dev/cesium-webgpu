/**
 * **Proton-style WebGL→WebGPU texture translation.** Implements the full
 * `gl.createTexture / bindTexture / texImage2D / texParameteri /
 *  pixelStorei / generateMipmap` upload pipeline as real WebGPU operations
 * rather than no-ops, so legacy code paths that allocate textures via the
 * compatibility stub actually get a working `GPUTexture` + sampler pair.
 *
 * Lifecycle:
 *   1. `createTexture()` returns a wrapper holding pending state (no GPU
 *      resource yet — width/height/format are unknown until first upload).
 *   2. `texParameteri()` and `pixelStorei()` mutate the wrapper's pending
 *      sampler descriptor and pixel-store flags.
 *   3. `texImage2D()` is what actually creates the `GPUTexture`. It picks
 *      the format from the WebGL `internalformat`/`type` triple, allocates
 *      with `mipLevelCount = floor(log2(max(w,h)))+1` so a later
 *      `generateMipmap()` call has somewhere to write, and uploads the
 *      data via `device.queue.writeTexture()` or `copyExternalImageToTexture()`.
 *   4. `generateMipmap()` lazily instantiates `WebGPUMipmapGenerator` and
 *      dispatches a real blit-down render pass on the active command encoder.
 *   5. The wrapper exposes `_webgpuTexture` (with `.texture`, `.view`,
 *      `.sampler`) so any caller that pokes at the WebGPU side directly
 *      sees the real resource.
 *
 * @see WebGLCompatibilityStub
 * @see WebGPUMipmapGenerator
 * @module WebGLStubTexture
 */

/// <reference types="@webgpu/types" />

import type {
  StubGPUTexture,
  StubTextureDiagnostics,
  StubTextureRegistry,
  StubTextureWrapper,
  WebGLStubState,
  LogUsageFn,
} from "./WebGLStubTypes.js";
import { intrinsicVideoSize } from "../WebGPUImageUpload.js";
import { isComputeMipGenerationEnabled } from "../WebGPUMipmapGenerator.js";
import { copyFramebufferToBoundTexture } from "./WebGLStubFramebufferCopy.js";
import { recordStubTextureTrace } from "./WebGLStubTextureTrace.js";
import {
  buildSampler,
  createPendingSamplerDesc,
  cubeFaceLayerForTarget,
  executeCompressedTexImage2D,
  executeCompressedTexSubImage2D,
  executeGenerateMipmap,
  executeTexSubImage2D,
  flipYBuffer,
  isCompressedTextureFormat,
  isExternalImageSource,
  mipLevelsFor,
  uploadTexImage2DImmediate,
  type DeferredByteUpload,
  type StubTexture,
  type TexImagePixelSource,
  type TextureAllocation,
} from "./WebGLStubTextureUploadHelpers.js";
import {
  webglToWebGPUTextureFormat,
  webglFilterToWebGPU,
  webglMipmapFilterToWebGPU,
  webglWrapToWebGPU,
  bytesPerTexel,
} from "../WebGLStateConverters.js";

/**
 * WebGL texture-related constants.
 */
export const TEXTURE_CONSTANTS = Object.freeze({
  TEXTURE_2D: 0x0de1,
  TEXTURE_CUBE_MAP: 0x8513,
  TEXTURE0: 0x84c0,
  UNPACK_ALIGNMENT: 0x0cf5,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_COLORSPACE_CONVERSION_WEBGL: 0x9243,
  NONE: 0,
  BROWSER_DEFAULT_WEBGL: 0x9244,
  TEXTURE_MAG_FILTER: 0x2800,
  TEXTURE_MIN_FILTER: 0x2801,
  TEXTURE_WRAP_S: 0x2802,
  TEXTURE_WRAP_T: 0x2803,
  TEXTURE_WRAP_R: 0x8072,
  GENERATE_MIPMAP_HINT: 0x8192,
});

const GL_TEXTURE_MAG_FILTER = 0x2800;
const GL_TEXTURE_MIN_FILTER = 0x2801;
const GL_TEXTURE_WRAP_S = 0x2802;
const GL_TEXTURE_WRAP_T = 0x2803;
const GL_TEXTURE_WRAP_R = 0x8072;
const GL_UNPACK_FLIP_Y_WEBGL = 0x9240;
const GL_UNPACK_PREMULTIPLY_ALPHA_WEBGL = 0x9241;
const GL_UNPACK_ALIGNMENT = 0x0cf5;

const GL_LINEAR = 0x2601;

function createNativeTexture(
  device: GPUDevice,
  wrapper: StubTexture,
  allocation: TextureAllocation,
): StubGPUTexture {
  const { width, height, format, mipLevelCount, depthOrArrayLayers } =
    allocation;
  const isPow2 = (v: number): boolean => v > 0 && (v & (v - 1)) === 0;
  const canUseSpdStorage =
    isComputeMipGenerationEnabled(device) &&
    !wrapper._isCubeMap &&
    depthOrArrayLayers === 1 &&
    mipLevelCount > 1 &&
    format === "rgba8unorm" &&
    isPow2(width) &&
    isPow2(height);
  const texture = device.createTexture({
    label: wrapper._isCubeMap ? "GLStub_CubeMap" : "GLStub_Texture",
    size: { width, height, depthOrArrayLayers },
    format,
    mipLevelCount,
    usage:
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.COPY_SRC |
      GPUTextureUsage.COPY_DST |
      (isCompressedTextureFormat(format)
        ? 0
        : GPUTextureUsage.RENDER_ATTACHMENT) |
      (canUseSpdStorage ? GPUTextureUsage.STORAGE_BINDING : 0),
    textureBindingViewDimension: wrapper._isCubeMap ? "cube" : "2d",
  } as GPUTextureDescriptor);

  try {
    const view = texture.createView({
      label: wrapper._isCubeMap ? "GLStub_CubeMapView" : "GLStub_TextureView",
      dimension: wrapper._isCubeMap ? "cube" : "2d",
    });
    const sampler = buildSampler(device, wrapper._samplerDesc);
    return {
      texture,
      view,
      sampler,
      width,
      height,
      format,
      mipLevelCount,
      depthOrArrayLayers,
      destroy() {
        texture.destroy();
      },
    };
  } catch (error) {
    // Texture creation is transactional: a failed view/sampler must not leak
    // the candidate or evict the previous generation's still-owned resource.
    try {
      texture.destroy();
    } catch {
      // Preserve the construction failure; the candidate was never published.
    }
    throw error;
  }
}

function runMipmapGeneration(
  state: WebGLStubState,
  realization: StubGPUTexture,
): boolean {
  if (realization.mipLevelCount <= 1) {
    return true;
  }
  // Texture uploads can finish while model commands are being prepared. Route
  // work through the context's frame-owned preparation queue so mip passes are
  // encoded once and submitted before the scene command buffer; never issue a
  // private queue.submit from the compatibility layer.
  return state.enqueueMipGeneration(
    realization.texture,
    realization.format,
    realization.mipLevelCount,
    mipGenerationOptionsFor(realization),
  );
}

function mipGenerationOptionsFor(realization: StubGPUTexture) {
  return {
    dimension: ((realization.depthOrArrayLayers ?? 1) === 6 ? "cube" : "2d") as
      "cube" | "2d",
    baseArrayLayer: 0,
    arrayLayerCount: realization.depthOrArrayLayers ?? 1,
  };
}

/** Level-0 raw bytes a deferred handle holds until its first native read. */
class GenerationSafeStubTexture implements StubTexture {
  _isPlaceholder = true;
  _samplerDesc = createPendingSamplerDesc();
  _isCubeMap = false;
  _destroyed = false;

  private _native: StubGPUTexture | null = null;
  private _nativeDevice: GPUDevice | null = null;
  private _nativeGeneration = -1;
  private _allocation: TextureAllocation | null = null;
  private _deferNativeAllocation = false;
  private _deferredByteUpload: DeferredByteUpload | null = null;
  private _deferredGeneration = -1;

  constructor(private readonly _state: WebGLStubState) {}

  _setDeferNativeAllocation(defer: boolean): void {
    this._deferNativeAllocation = defer;
  }

  _isDeferringNativeAllocation(): boolean {
    return this._deferNativeAllocation;
  }

  _hasLiveNativeForCurrentTuple(): boolean {
    return (
      !this._destroyed &&
      this._native !== null &&
      this._nativeDevice === this._state.device &&
      this._nativeGeneration === this._state.resourceGeneration
    );
  }

  _setDeferredByteUpload(
    allocation: TextureAllocation,
    upload: DeferredByteUpload,
    resourceGeneration: number,
  ): void {
    this._allocation = allocation;
    this._deferredByteUpload = upload;
    this._deferredGeneration = resourceGeneration;
  }

  get _webgpuTexture(): StubGPUTexture | null {
    const device = this._state.device;
    return device
      ? this._getWebGPUTextureForDevice(device, this._state.resourceGeneration)
      : null;
  }

  get _texture(): GPUTexture | null {
    return this._webgpuTexture?.texture ?? null;
  }

  _getWebGPUTextureForDevice(
    device: GPUDevice,
    resourceGeneration: number,
  ): StubGPUTexture | null {
    if (
      this._destroyed ||
      device !== this._state.device ||
      resourceGeneration !== this._state.resourceGeneration
    ) {
      return null;
    }
    if (
      this._native &&
      this._nativeDevice === device &&
      this._nativeGeneration === resourceGeneration
    ) {
      return this._native;
    }
    if (
      this._deferredByteUpload !== null &&
      this._allocation !== null &&
      this._deferredGeneration === resourceGeneration
    ) {
      const pending = this._deferredByteUpload;
      const allocation = this._allocation;
      this._deferredByteUpload = null;
      this._deferredGeneration = -1;
      const candidate = createNativeTexture(device, this, allocation);
      this._commitWebGPUTexture(device, resourceGeneration, candidate);
      device.queue.writeTexture(
        {
          texture: candidate.texture,
          mipLevel: pending.level,
          origin: { x: 0, y: 0, z: pending.layer },
        },
        pending.bytes,
        {
          bytesPerRow: pending.bytesPerRow,
          rowsPerImage: pending.rowsPerImage,
        },
        {
          width: pending.width,
          height: pending.height,
          depthOrArrayLayers: 1,
        },
      );
      return candidate;
    }
    return null;
  }

  _commitWebGPUTexture(
    device: GPUDevice,
    resourceGeneration: number,
    realization: StubGPUTexture,
  ): void {
    const previous = this._native;
    this._deferredByteUpload = null;
    this._deferredGeneration = -1;
    this._native = realization;
    this._nativeDevice = device;
    this._nativeGeneration = resourceGeneration;
    if (previous && previous !== realization) {
      try {
        this._state.cancelMipGeneration(previous.texture);
      } catch {
        // Cancellation is bookkeeping-only. Still retire the old native below.
      }
      try {
        previous.destroy();
      } catch {
        // The replacement tuple is already authoritative. A synthetic/lost
        // old-native destroy failure must not prevent the caller from uploading
        // the new contents into that replacement.
      }
    }
  }

  _setAllocation(allocation: TextureAllocation): void {
    this._allocation = allocation;
  }

  _getAllocation(): TextureAllocation | null {
    return this._allocation;
  }

  _invalidateNative(): void {
    const native = this._native;
    this._native = null;
    this._nativeDevice = null;
    this._nativeGeneration = -1;
    this._deferredByteUpload = null;
    this._deferredGeneration = -1;
    if (native) {
      let cancellationError: unknown;
      try {
        this._state.cancelMipGeneration(native.texture);
      } catch (error) {
        cancellationError = error;
      }
      try {
        native.destroy();
      } catch (error) {
        throw cancellationError ?? error;
      }
      if (cancellationError !== undefined) {
        throw cancellationError;
      }
    }
  }

  _destroyLogical(): void {
    if (this._destroyed) return;
    this._destroyed = true;
    this._allocation = null;
    this._deferredByteUpload = null;
    this._deferredGeneration = -1;
    this._invalidateNative();
  }

  _getDiagnostics() {
    return {
      liveTexture: this._native !== null,
    };
  }
}

type GenerationSafeTextureHandle = StubTextureWrapper & {
  _invalidateNative(): void;
  _destroyLogical(): void;
  _getDiagnostics(): {
    liveTexture: boolean;
  };
};

/** Context-local registry used by recovery and final context teardown. */
export class WebGLStubTextureRegistry implements StubTextureRegistry {
  private readonly _handles = new Set<StubTextureWrapper>();

  register(handle: StubTextureWrapper): void {
    this._handles.add(handle);
  }

  unregister(handle: StubTextureWrapper): void {
    this._handles.delete(handle);
  }

  invalidateDeviceGeneration(): void {
    let firstDestroyError: unknown;
    let hasDestroyError = false;
    for (const handle of this._handles) {
      try {
        (handle as GenerationSafeTextureHandle)._invalidateNative();
      } catch (error) {
        if (!hasDestroyError) {
          firstDestroyError = error;
          hasDestroyError = true;
        }
      }
    }
    if (hasDestroyError) {
      throw firstDestroyError;
    }
  }

  destroy(): void {
    const handles = Array.from(this._handles);
    this._handles.clear();
    let firstDestroyError: unknown;
    let hasDestroyError = false;
    for (const handle of handles) {
      try {
        (handle as GenerationSafeTextureHandle)._destroyLogical();
      } catch (error) {
        if (!hasDestroyError) {
          firstDestroyError = error;
          hasDestroyError = true;
        }
      }
    }
    if (hasDestroyError) {
      throw firstDestroyError;
    }
  }

  getDiagnostics(): StubTextureDiagnostics {
    let liveTextureCount = 0;
    for (const value of this._handles) {
      const diagnostics = (
        value as GenerationSafeTextureHandle
      )._getDiagnostics();
      if (diagnostics.liveTexture) liveTextureCount++;
    }
    return Object.freeze({
      registeredHandleCount: this._handles.size,
      liveTextureCount,
    });
  }
}

/**
 * Resolve a compatibility-stub texture for one exact ownership tuple.
 * Wrappers without generation-aware ownership metadata are rejected. Falling
 * back to a direct property could reuse a native from another device/epoch.
 */
export function getWebGPUTextureForDevice(
  wrapper: StubTextureWrapper | null | undefined,
  device: GPUDevice,
  resourceGeneration: number,
): StubGPUTexture | null {
  if (typeof wrapper?._getWebGPUTextureForDevice !== "function") return null;
  return wrapper._getWebGPUTextureForDevice(device, resourceGeneration);
}

/** Allocate or reuse the current tuple's native storage for texImage2D. */
function ensureTextureAllocated(
  state: WebGLStubState,
  wrapper: GenerationSafeStubTexture,
  width: number,
  height: number,
  format: GPUTextureFormat,
): StubGPUTexture {
  const device = state.device!;
  const layers = wrapper._isCubeMap ? 6 : 1;
  const allocation: TextureAllocation = {
    width,
    height,
    format,
    // Compatibility uploads may provide an authored chain one level at a
    // time (especially KTX2/block-compressed textures). Reserve that immutable
    // storage whenever the sampler requests mips even when the automatic
    // filtering blit cannot generate this format.
    mipLevelCount: wrapper._samplerDesc.wantsMipmaps
      ? mipLevelsFor(width, height)
      : 1,
    depthOrArrayLayers: layers,
  };
  const logical = wrapper._getAllocation();
  if (
    logical &&
    logical.width === width &&
    logical.height === height &&
    logical.format === format &&
    logical.depthOrArrayLayers === layers &&
    logical.mipLevelCount === allocation.mipLevelCount
  ) {
    const current = wrapper._getWebGPUTextureForDevice(
      device,
      state.resourceGeneration,
    );
    if (current) return current;
  }

  // Candidate construction completes before publication; the old native
  // owner remains intact if createTexture/createView/createSampler throws.
  const candidate = createNativeTexture(device, wrapper, allocation);
  wrapper._setAllocation(allocation);
  wrapper._commitWebGPUTexture(device, state.resourceGeneration, candidate);
  return candidate;
}

/**
 * Creates texture-related stub methods that perform real WebGL→WebGPU
 * translation rather than logging no-ops.
 */
export function createTextureStubs(
  state: WebGLStubState,
  logUsage: LogUsageFn,
) {
  // A framebuffer copy is a command-encoder operation, unlike queue.writeTexture
  // and copyExternalImageToTexture. Remember the exact encoder that recorded a
  // level-0 copy so a following generateMipmap can append its passes after the
  // copy in that encoder instead of incorrectly placing them in the earlier
  // frame-preparation submit. A later queue.writeTexture/external upload does
  // NOT clear this marker: queue operations execute before the eventual frame
  // command buffer regardless of JS call order, so the coherent realizable
  // order is queue upload -> recorded copy -> same-encoder mips. Exact WebGL
  // copy-then-upload ordering requires a future encoder-recorded upload path
  // or frame segmentation; moving mips back to prep would make base/tails
  // disagree in the current architecture.
  const commandEncodedBaseCopies = new WeakMap<GPUTexture, GPUCommandEncoder>();

  return {
    activeTexture: (unit: number) => {
      state.activeTextureUnit = unit - 0x84c0;
    },

    bindTexture: (target: number, texture: StubTexture | null) => {
      state.textureBindings.set(state.activeTextureUnit, { target, texture });
      // Latch cubemap flag on the wrapper the first time we see the
      // texture bound as `TEXTURE_CUBE_MAP`. This lets
      // `ensureTextureAllocated` pick a 6-layer texture + cube view
      // BEFORE the first face upload arrives (face uploads use
      // `TEXTURE_CUBE_MAP_POSITIVE_X` etc. as the target, not the
      // cube-map enum). Without this latch, the first face upload
      // races the layer-count decision and creates a 1-layer 2D
      // texture, then subsequent face uploads silently overwrite it.
      if (texture && target === 0x8513 /* TEXTURE_CUBE_MAP */) {
        texture._isCubeMap = true;
      }
    },

    createTexture: (): StubTexture => {
      const texture = new GenerationSafeStubTexture(state);
      state.textureRegistry.register(texture);
      return texture;
    },

    deleteTexture: (texture: StubTexture | null) => {
      if (!texture) return;
      state.textureRegistry.unregister(texture);
      texture._destroyLogical();
    },

    /** Release every native handle from the invalid device generation. */
    invalidateCompatibilityTextureHandles: () => {
      const mipmapGenerator = state.mipmapGenerator;
      state.mipmapGenerator = null;
      let firstDestroyError: unknown;
      try {
        state.textureRegistry.invalidateDeviceGeneration();
      } catch (error) {
        firstDestroyError = error;
      }
      try {
        mipmapGenerator?.destroy?.();
      } catch (error) {
        firstDestroyError ??= error;
      }
      if (firstDestroyError !== undefined) {
        throw firstDestroyError;
      }
    },

    /** Final context teardown: release native handles and registry entries. */
    destroyCompatibilityTextureHandles: () => {
      state.textureBindings.clear();
      const mipmapGenerator = state.mipmapGenerator;
      state.mipmapGenerator = null;
      let firstDestroyError: unknown;
      try {
        state.textureRegistry.destroy();
      } catch (error) {
        firstDestroyError = error;
      }
      try {
        mipmapGenerator?.destroy?.();
      } catch (error) {
        firstDestroyError ??= error;
      }
      if (firstDestroyError !== undefined) {
        throw firstDestroyError;
      }
    },

    getCompatibilityTextureDiagnostics: (): StubTextureDiagnostics =>
      state.textureRegistry.getDiagnostics(),

    /**
     * `pixelStorei(pname, value)` — records the pixel-store flags so
     * `texImage2D` can correctly orient incoming row-major data. Only
     * the WebGL flags WebGPU has no native equivalent for are tracked;
     * UNPACK_ALIGNMENT is recorded but rarely matters because
     * `queue.writeTexture` takes its own `bytesPerRow`.
     */
    pixelStorei: (pname: number, value: number | boolean) => {
      switch (pname) {
        case GL_UNPACK_FLIP_Y_WEBGL:
          state.pixelStore.unpackFlipY = !!value;
          break;
        case GL_UNPACK_PREMULTIPLY_ALPHA_WEBGL:
          state.pixelStore.unpackPremultiplyAlpha = !!value;
          break;
        case GL_UNPACK_ALIGNMENT:
          state.pixelStore.unpackAlignment =
            typeof value === "number" ? value : 4;
          break;
      }
    },

    /**
     * `texParameteri(target, pname, param)` — records sampler state on
     * the currently-bound texture wrapper so the GPUSampler built at
     * upload time matches the WebGL configuration.
     */
    texParameteri: (_target: number, pname: number, param: number) => {
      const binding = state.textureBindings.get(state.activeTextureUnit);
      const wrapper = binding?.texture as StubTexture | undefined;
      if (!wrapper?._samplerDesc) return;
      const desc = wrapper._samplerDesc;
      switch (pname) {
        case GL_TEXTURE_MAG_FILTER:
          desc.magFilter = webglFilterToWebGPU(param);
          break;
        case GL_TEXTURE_MIN_FILTER:
          desc.minFilter = webglFilterToWebGPU(param);
          desc.mipmapFilter = webglMipmapFilterToWebGPU(param);
          // The WebGL convention "min filter mentions MIPMAP" → caller
          // wants a mip chain. Single-level filters (LINEAR / NEAREST)
          // imply they don't.
          desc.wantsMipmaps =
            param !== GL_LINEAR && param >= 0x2700; /* NEAREST_MIPMAP_NEAREST */
          break;
        case GL_TEXTURE_WRAP_S:
          desc.addressModeU = webglWrapToWebGPU(param);
          break;
        case GL_TEXTURE_WRAP_T:
          desc.addressModeV = webglWrapToWebGPU(param);
          break;
        case GL_TEXTURE_WRAP_R:
          desc.addressModeW = webglWrapToWebGPU(param);
          break;
      }
    },

    /**
     * Translates `gl.texImage2D()` to a real WebGPU texture allocation +
     * upload. Supports the WebGL2 9-arg form `(target, level,
     * internalformat, width, height, border, format, type, pixels)` and
     * the legacy 6-arg form `(target, level, internalformat, format, type,
     * source)` where `source` is an HTMLImageElement / Canvas /
     * ImageBitmap / etc. — the dimensions are read off `source.width` /
     * `source.height` in the latter case.
     *
     * The wrapper's `_samplerDesc` is consulted to decide whether to
     * allocate a full mip chain. The format is selected from the
     * `internalformat` + `type` arguments via `webglToWebGPUTextureFormat`.
     */
    texImage2D: (
      _target: number,
      level: number,
      internalformat: number,
      widthOrFormat: number,
      heightOrType: number,
      borderOrSource: number | TexImagePixelSource,
      formatArg?: number,
      typeArg?: number,
      pixelsArg?: TexImagePixelSource | null,
    ) => {
      const binding = state.textureBindings.get(state.activeTextureUnit);
      const wrapper = binding?.texture as StubTexture | undefined;
      if (!wrapper || !state.device) return;

      // Disambiguate the two overloads based on argc.
      let width: number;
      let height: number;
      let format: number;
      let type: number;
      let pixels: TexImagePixelSource | null;
      if (typeof formatArg === "number" && typeof typeArg === "number") {
        // 9-arg form: (target, level, internalformat, width, height, border, format, type, pixels)
        width = widthOrFormat;
        height = heightOrType;
        format = formatArg;
        type = typeArg;
        pixels = pixelsArg ?? null;
      } else {
        // 6-arg form: (target, level, internalformat, format, type, source)
        format = widthOrFormat;
        type = heightOrType;
        pixels = borderOrSource as TexImagePixelSource;
        if (!pixels) return;
        const imgSrc = pixels as {
          width?: number;
          height?: number;
          videoWidth?: number;
          videoHeight?: number;
        };
        const video = intrinsicVideoSize(imgSrc);
        width = video ? video.width : (imgSrc.width ?? 0);
        height = video ? video.height : (imgSrc.height ?? 0);
        //>>includeStart('debug', pragmas.debug);
        if (video) {
          recordStubTextureTrace("texImage2D.video", {
            width,
            height,
            elementWidth: imgSrc.width,
            elementHeight: imgSrc.height,
          });
        }
        //>>includeEnd('debug');
      }

      if (width <= 0 || height <= 0) {
        //>>includeStart('debug', pragmas.debug);
        recordStubTextureTrace("texImage2D.zeroSize", { width, height });
        //>>includeEnd('debug');
        return;
      }

      const gpuFormat = webglToWebGPUTextureFormat(
        internalformat,
        format,
        type,
      );

      // Cube face target detection. CubeMap.js binds the underlying
      // texture as `TEXTURE_CUBE_MAP` then issues per-face uploads
      // with the face-specific target enum (POSITIVE_X = 0x8515, etc).
      // The face index becomes the WebGPU `origin.z` for the upload.
      const faceLayer = cubeFaceLayerForTarget(_target);
      if (faceLayer !== null) {
        // Per-face upload — promote wrapper to cubemap so
        // `ensureTextureAllocated` picks a 6-layer texture even when
        // `bindTexture(TEXTURE_CUBE_MAP, …)` was missed (some
        // resource-cache paths bind the face target directly).
        wrapper._isCubeMap = true;
      }

      // Only resize the underlying GPU texture from the BASE level upload.
      // Higher-level uploads (mip > 0) target an existing allocation; if we
      // re-ran ensureTextureAllocated for mip=N with the level-N dimensions,
      // we'd shrink the texture (mipLevelCount = log2(N) + 1) and destroy
      // every other mip uploaded so far. The Cesium OSM Buildings demo hits
      // this — its imagery layer uploads level 0 (256x256 → mipLevelCount 9)
      // then walks levels 1..8 with their downscaled sizes. Without the
      // guard, the level-7 upload destroys + recreates a 2x2/2-level
      // texture, then level-8 fails with "MipLevel (8) > number of mip
      // levels (1)".
      // When a caller opted into deferred compatibility allocation (for
      // example, composite hydrography or water-provider masks whose WebGPU
      // renderer uploads a dedicated texture directly from `_webgpuSource`),
      // record the logical allocation and retain the level-0 raw byte payload
      // without creating a redundant `GLStub_Texture` on the device. Any later
      // compatibility read (`_webgpuTexture`, `texSubImage2D`, `generateMipmap`
      // or framebuffer attachment) lazily materializes and uploads it once.
      if (
        wrapper instanceof GenerationSafeStubTexture &&
        wrapper._isDeferringNativeAllocation() &&
        !wrapper._hasLiveNativeForCurrentTuple() &&
        level === 0 &&
        !wrapper._isCubeMap &&
        pixels !== null &&
        !isExternalImageSource(pixels)
      ) {
        const bpt = bytesPerTexel(gpuFormat);
        const bytesPerRow = width * bpt;
        let deferredBytes: Uint8Array | null = null;
        if (pixels instanceof Uint8Array) {
          deferredBytes = pixels;
        } else if (pixels instanceof ArrayBuffer) {
          deferredBytes = new Uint8Array(pixels);
        } else if (ArrayBuffer.isView(pixels)) {
          deferredBytes = new Uint8Array(
            pixels.buffer,
            pixels.byteOffset,
            pixels.byteLength,
          );
        }
        if (!deferredBytes) {
          return;
        }
        if (state.pixelStore.unpackFlipY) {
          deferredBytes = flipYBuffer(height, bytesPerRow, deferredBytes);
        }
        wrapper._setDeferredByteUpload(
          {
            width,
            height,
            format: gpuFormat,
            mipLevelCount: wrapper._samplerDesc.wantsMipmaps
              ? mipLevelsFor(width, height)
              : 1,
            depthOrArrayLayers: 1,
          },
          {
            bytes: deferredBytes,
            bytesPerRow,
            rowsPerImage: height,
            width,
            height,
            layer: faceLayer ?? 0,
            level: 0,
          },
          state.resourceGeneration,
        );
        return;
      }

      if (level === 0 || !wrapper._webgpuTexture) {
        ensureTextureAllocated(
          state,
          wrapper as GenerationSafeStubTexture,
          width,
          height,
          gpuFormat,
        );
      }
      const tex = wrapper._webgpuTexture!;
      // Skip uploads that target a level beyond what we allocated. WebGL
      // would silently no-op too; without this guard the warning channel
      // gets spammed every frame on imagery-tile-heavy scenes.
      if (level >= tex.mipLevelCount) return;

      if (!pixels) {
        return;
      }

      uploadTexImage2DImmediate(
        state,
        logUsage,
        tex,
        level,
        width,
        height,
        gpuFormat,
        faceLayer ?? 0,
        pixels,
      );
    },

    texSubImage2D: (
      _target: number,
      level: number,
      xoffset: number,
      yoffset: number,
      widthOrFormat: number,
      heightOrType: number,
      formatOrSource: number | TexImagePixelSource,
      typeArg?: number,
      pixelsArg?: ArrayBufferView | null,
    ) =>
      executeTexSubImage2D(
        state,
        logUsage,
        _target,
        level,
        xoffset,
        yoffset,
        widthOrFormat,
        heightOrType,
        formatOrSource,
        typeArg,
        pixelsArg,
      ),

    compressedTexImage2D: (
      _target: number,
      level: number,
      internalformat: number,
      width: number,
      height: number,
      _border: number,
      data: ArrayBufferView,
    ) =>
      executeCompressedTexImage2D(
        state,
        logUsage,
        (wrapper, w, h, fmt) => {
          ensureTextureAllocated(
            state,
            wrapper as GenerationSafeStubTexture,
            w,
            h,
            fmt,
          );
        },
        _target,
        level,
        internalformat,
        width,
        height,
        data,
      ),

    compressedTexSubImage2D: (
      _target: number,
      level: number,
      xoffset: number,
      yoffset: number,
      width: number,
      height: number,
      _format: number,
      data: ArrayBufferView,
    ) =>
      executeCompressedTexSubImage2D(
        state,
        logUsage,
        _target,
        level,
        xoffset,
        yoffset,
        width,
        height,
        _format,
        data,
      ),

    copyTexImage2D: (
      target: number,
      level: number,
      _internalformat: number,
      x: number,
      y: number,
      width: number,
      height: number,
      _border: number,
    ) =>
      copyFramebufferToBoundTexture(
        state,
        commandEncodedBaseCopies,
        logUsage,
        "copyTexImage2D",
        target,
        level,
        { x, y, destinationX: 0, destinationY: 0, width, height },
      ),

    copyTexSubImage2D: (
      target: number,
      level: number,
      xoffset: number,
      yoffset: number,
      x: number,
      y: number,
      width: number,
      height: number,
    ) =>
      copyFramebufferToBoundTexture(
        state,
        commandEncodedBaseCopies,
        logUsage,
        "copyTexSubImage2D",
        target,
        level,
        { x, y, destinationX: xoffset, destinationY: yoffset, width, height },
      ),

    /** Frame-owned `gl.generateMipmap()` preparation. */
    generateMipmap: (_target: number) =>
      executeGenerateMipmap(
        state,
        logUsage,
        commandEncodedBaseCopies,
        mipGenerationOptionsFor,
        (tex) => runMipmapGeneration(state, tex),
      ),

    hint: () => logUsage("hint", "Not applicable in WebGPU"),
  };
}
