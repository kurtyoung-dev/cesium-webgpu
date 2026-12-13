/// <reference types="@webgpu/types" />
/**
 * Water-mask GPU texture resolution and cache retirement for
 * `WebGPUGlobeSurfaceRenderer`:
 *
 *   - `getOrCreateWaterMaskTexture(host, waterMaskTex)` — borrows an
 *     already-realized compatibility-stub texture for terrain-owned masks on
 *     the same device, or uploads and caches a single `rgba8unorm` /
 *     `r8unorm` texture for composite hydrography, water-provider, or
 *     cross-device masks without touching a deferred compatibility stub.
 *   - `clearWaterMaskTextureCache(host, immediate)` — retires all cached
 *     water-mask textures either immediately on renderer teardown or through
 *     the context's deferred end-of-frame retirement queue.
 *
 * @module WebGPUGlobeSurfaceWaterMasks
 */

import type { ImageryGPUTexture } from "./WebGPUGlobeSurfaceTypes.js";
import type { ImageryRealizationContext } from "./WebGPUGlobeSurfaceTextures.js";

/**
 * Renderer surface accessed by the water-mask texture cache helpers.
 */
export interface WaterMaskTextureHost {
  readonly _device: GPUDevice | null;
  readonly _waterMaskTextureCache: Map<string, ImageryGPUTexture>;
  _webgpuContext?: Pick<
    ImageryRealizationContext,
    "scheduleTextureDestroy" | "noteInlineTextureDestroy"
  > | null;
}

type StubBackedWaterMaskTexture = Omit<CesiumTextureWithSource, "_texture"> & {
  _context?: {
    device?: GPUDevice | null;
  };
  _texture?: {
    _webgpuTexture?: {
      texture: GPUTexture;
      view: GPUTextureView;
    } | null;
  };
};

export function retireWaterMaskTexture(
  host: WaterMaskTextureHost,
  texture: GPUTexture,
  immediate: boolean,
): void {
  const context = host._webgpuContext;
  if (!immediate && typeof context?.scheduleTextureDestroy === "function") {
    context.scheduleTextureDestroy(texture);
    return;
  }
  context?.noteInlineTextureDestroy?.(texture);
  texture.destroy();
}

/**
 * Retires and clears every renderer-owned water-mask GPU texture.
 *
 * @param host Renderer host owning `_waterMaskTextureCache`.
 * @param immediate True during `renderer.destroy()` to stamp inline destruction
 *   and destroy immediately; false during live rendering to defer destruction
 *   past any open frame encoders via `scheduleTextureDestroy`.
 */
export function clearWaterMaskTextureCache(
  host: WaterMaskTextureHost,
  immediate: boolean,
): void {
  for (const [, cached] of host._waterMaskTextureCache) {
    retireWaterMaskTexture(host, cached.texture, immediate);
  }
  host._waterMaskTextureCache.clear();
}

/**
 * Resolve a `GPUTextureView` for a water-mask texture.
 *
 * On a WebGPU context, terrain-owned `Texture` objects whose compatibility
 * stub already realized a native `GPUTexture` on the same `GPUDevice` lend
 * their stable view directly. Composite hydrography masks and water-provider
 * masks defer compatibility-stub allocation at `Texture.create` time and
 * allocate a single renderer-owned `GPUTexture` here, so reading
 * `wm._texture._webgpuTexture` is gated strictly behind the terrain-owned
 * branch to avoid triggering lazy stub materialization.
 *
 * The fallback payload has three source shapes (see
 * `createWaterMaskTextureIfNeeded`):
 *
 *   - `{width, height, arrayBufferView}` — LUMINANCE typed array (the
 *     quantized-mesh 256×256 mask and the shared 1×1 all-water texture).
 *     Uploaded unchanged as single-mip `r8unorm` via `writeTexture`.
 *   - `{width, height, arrayBufferView, rgbaArrayBufferView}` — the composite
 *     hydrography mask. The R channel carries the luminance mask; G, B and A
 *     carry water type, bathymetry/optics class, and river tangent/elevation
 *     metadata. Uploaded once as `rgba8unorm` from the RGBA payload while WebGL
 *     retains only its `PixelFormat.LUMINANCE` texture.
 *   - `ImageBitmap` — uploaded via `copyExternalImageToTexture` with
 *     `flipY: false`, matching `Texture.create({ flipY: false })`.
 *
 * Both routes preserve WebGL's north-first texture row order.
 * `GlobeTerrain.wgsl` applies WebGL's post-translation `1.0 - y` coordinate
 * transform at sampling time, including inherited ancestor-mask transforms.
 * Only renderer-owned uploads enter `_waterMaskTextureCache`; their registered
 * cleanup retires through `scheduleTextureDestroy` at refcount zero.
 * Stub-native terrain textures remain solely owned and destroyed by `Texture`.
 */
export function getOrCreateWaterMaskTexture(
  host: WaterMaskTextureHost,
  waterMaskTex: CesiumOpaqueTexture,
): GPUTextureView | null {
  const wm = waterMaskTex as StubBackedWaterMaskTexture;
  const device = host._device;
  const texelSource = wm._webgpuSource as
    CesiumLuminanceTexelSource | undefined;
  const hasRgbaHydroPayload = !!texelSource?.rgbaArrayBufferView;
  // A mask a water provider built is never served from the stub's own texture
  // (label `GLStub_Texture`): it gets one created here under a stable water
  // label, so a device census that wraps `createTexture` sees every water
  // mask by its label at creation. A terrain's own mask
  // keeps the base path.
  const isWaterProviderMask = texelSource?.waterProviderMask === true;
  if (
    !hasRgbaHydroPayload &&
    !isWaterProviderMask &&
    device !== null &&
    wm._context?.device === device
  ) {
    const native = wm._texture?._webgpuTexture;
    if (native?.texture && native.view) {
      return native.view;
    }
  }

  const cacheKey = `wm_${wm._id || "default"}`;
  const cached = host._waterMaskTextureCache.get(cacheKey);
  if (cached) {
    return cached.view;
  }

  const source = wm._webgpuSource ?? wm._source ?? wm.image;
  if (!source) {
    return null;
  }

  if (device === null) {
    return null;
  }
  const cache = host._waterMaskTextureCache;
  try {
    let texture: GPUTexture;
    let width: number;
    let height: number;

    if (
      source instanceof ImageBitmap ||
      source instanceof HTMLCanvasElement ||
      source instanceof HTMLImageElement
    ) {
      if (source instanceof HTMLImageElement) {
        // Same undecoded-image guard as `uploadImageSource`.
        if (!source.complete || source.naturalWidth === 0) {
          return null;
        }
        width = source.naturalWidth || source.width;
        height = source.naturalHeight || source.height;
      } else {
        width = source.width;
        height = source.height;
      }
      if (width === 0 || height === 0) {
        return null;
      }
      texture = device.createTexture({
        label: `Globe ${cacheKey}`,
        size: [width, height],
        format: "rgba8unorm",
        usage:
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_DST |
          GPUTextureUsage.RENDER_ATTACHMENT,
      });
      device.queue.copyExternalImageToTexture(
        { source, flipY: false },
        { texture, colorSpace: "srgb" },
        [width, height],
      );
    } else {
      const texels = source as CesiumLuminanceTexelSource;
      const data = texels.arrayBufferView;
      const rgbaData = texels.rgbaArrayBufferView;
      width = texels.width;
      height = texels.height;
      if (
        !data ||
        !(width > 0) ||
        !(height > 0) ||
        data.length < width * height
      ) {
        return null;
      }
      if (rgbaData && rgbaData.length >= width * height * 4) {
        // A stable class prefix: the device-loss census finds every
        // composite hydrography mask by it; the r8 branch keeps base's label.
        texture = device.createTexture({
          label: `Globe water hydro mask ${cacheKey}`,
          size: [width, height],
          format: "rgba8unorm",
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        });
        device.queue.writeTexture(
          { texture },
          rgbaData,
          { bytesPerRow: width * 4, rowsPerImage: height },
          [width, height],
        );
      } else {
        texture = device.createTexture({
          label: isWaterProviderMask
            ? `Globe water mask ${cacheKey}`
            : `Globe ${cacheKey}`,
          size: [width, height],
          format: "r8unorm",
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        });
        device.queue.writeTexture(
          { texture },
          data,
          { bytesPerRow: width, rowsPerImage: height },
          [width, height],
        );
      }
    }

    const view = texture.createView();
    cache.set(cacheKey, {
      texture,
      view,
      sourceWidth: width,
      sourceHeight: height,
    });
    // Release the GPU copy when the owning Cesium Texture is destroyed
    // (GlobeSurfaceTile.freeResources → refcount 0). Identity-guarded so
    // a later re-upload under a reused `_id` is not clobbered, and routed
    // through `scheduleTextureDestroy` when a WebGPU context is present.
    const previousCleanup = wm._webgpuTextureCacheCleanup;
    wm._webgpuTextureCacheCleanup = () => {
      previousCleanup?.();
      if (cache.get(cacheKey)?.texture === texture) {
        cache.delete(cacheKey);
        retireWaterMaskTexture(host, texture, false);
      }
    };
    return view;
  } catch (e) {
    // Same rationale as `uploadImageSource`: a throw here is a real fault
    // (OOM / lost device); surface it permanently and let the caller's
    // cache-miss retry handle recoverable cases.
    const message = e instanceof Error ? e.message : String(e);
    console.error(
      `[CesiumJS:webgpu] water-mask upload failed for "${cacheKey}": ${message}`,
    );
    return null;
  }
}
