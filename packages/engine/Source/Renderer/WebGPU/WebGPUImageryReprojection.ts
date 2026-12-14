/// <reference types="@webgpu/types" />

import {
  makeBindGroupLayout,
  uniformBuffer as uniformBufferEntry,
  texture as textureEntry,
  sampler as samplerEntry,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
import {
  isComputeMipGenerationEnabled,
  WebGPUMipmapGenerator,
} from "./WebGPUMipmapGenerator.js";
// The shader's single source is
// `packages/engine/Source/Shaders/WebGPU/ReprojectWebMercator.wgsl`; the gulp
// build emits a `.js` wrapper exporting it as a default string. Importing that
// wrapper keeps this file from carrying a second copy of the WGSL, which can
// drift from the `.wgsl` the GLSL pair is kept in lockstep with.
import ReprojectWebMercatorWGSL from "../../Shaders/WebGPU/ReprojectWebMercator.js";

// Lazily-allocated mipmap generator, shared across reprojection calls
// per GPUDevice so multi-context / multi-device scenes stay isolated.
let _reprojMipmapGenerators = new WeakMap<GPUDevice, WebGPUMipmapGenerator>();
function ensureReprojectionMipmapGenerator(
  device: GPUDevice,
): WebGPUMipmapGenerator {
  let gen = _reprojMipmapGenerators.get(device);
  if (!gen) {
    gen = new WebGPUMipmapGenerator(device);
    _reprojMipmapGenerators.set(device, gen);
  }
  return gen;
}

/**
 * WebGPU imagery reprojection — converts Web Mercator imagery tiles to
 * Geographic (equirectangular) projection via a render-to-texture pass.
 *
 * The WebGL path uses a 64-row vertex grid with pre-computed Mercator T values
 * and a GPGPU ComputeCommand. This WebGPU implementation uses a simpler
 * full-screen triangle with the Mercator math done in the fragment shader.
 *
 * Registered as a feature renderer (IMAGERY_REPROJECTION) so scene code
 * accesses it via `context.getFeatureRenderer(FeatureRendererKey.IMAGERY_REPROJECTION)`.
 *
 * @module WebGPUImageryReprojection
 * @private
 */

/** Cached pipeline + bind group layout — shared across all reprojection calls */
interface ReprojectCache {
  pipeline: GPURenderPipeline;
  bindGroupLayout: GPUBindGroupLayout;
  sampler: GPUSampler;
  uniformBuffer: GPUBuffer;
  uniformScratch: Float32Array;
  batchUniformBuffers: GPUBuffer[];
}

interface ReprojectBatchState {
  encoder: GPUCommandEncoder;
  slotsUsed: number;
}

interface PendingReprojectJob {
  sourceTexture: GPUTexture;
  outputTexture: GPUTexture;
  southLatitude: number;
  northLatitude: number;
  preserveAlpha: boolean;
}

export interface ImageryMipQueueContext {
  enqueueTextureMipGeneration(
    texture: GPUTexture,
    format: GPUTextureFormat,
    mipLevelCount: number,
  ): boolean;
}

/**
 * Storage binding usage for an imagery texture. It is set only for a device
 * whose context was created with `computeMipGeneration`, where a compute pass
 * writes the mip chain; otherwise the mips are blitted and the usage is absent.
 *
 * @param device - The GPU device the texture is created on
 * @returns `GPUTextureUsage.STORAGE_BINDING`, or 0
 * @private
 */
function imageryStorageUsage(device: GPUDevice): number {
  if (!isComputeMipGenerationEnabled(device)) {
    return 0;
  }
  return typeof GPUTextureUsage !== "undefined"
    ? GPUTextureUsage.STORAGE_BINDING
    : 0x08;
}

const MAX_REPROJECT_BATCH_SLOTS = 32;
let _cacheByDevice = new WeakMap<GPUDevice, ReprojectCache>();
let _batchByDevice = new WeakMap<GPUDevice, ReprojectBatchState>();
let _pendingReprojectsByDevice = new WeakMap<
  GPUDevice,
  PendingReprojectJob[]
>();
const _trackedCaches = new Set<ReprojectCache>();

/**
 * Returns the format string for the output texture. WebGPU imagery textures
 * are typically rgba8unorm.
 */
function getOutputFormat(): GPUTextureFormat {
  return "rgba8unorm";
}

function ensureCache(device: GPUDevice): ReprojectCache {
  const existing = _cacheByDevice.get(device);
  if (existing) {
    return existing;
  }

  const shaderModule = device.createShaderModule({
    label: "ReprojectWebMercator",
    code: ReprojectWebMercatorWGSL,
  });

  const bindGroupLayout = makeBindGroupLayout(
    device,
    "ReprojectWebMercator BGL",
    [
      uniformBufferEntry(0, Stage.FRAGMENT),
      textureEntry(1, Stage.FRAGMENT),
      samplerEntry(2, Stage.FRAGMENT),
    ],
  );

  const pipelineLayout = device.createPipelineLayout({
    label: "ReprojectWebMercator PipelineLayout",
    bindGroupLayouts: [bindGroupLayout],
  });

  const pipeline = device.createRenderPipeline({
    label: "ReprojectWebMercator Pipeline",
    layout: pipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexMain",
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentMain",
      targets: [{ format: getOutputFormat() }],
    },
    primitive: {
      topology: "triangle-list",
    },
  });

  const sampler = device.createSampler({
    label: "ReprojectWebMercator Sampler",
    minFilter: "linear",
    magFilter: "linear",
    addressModeU: "clamp-to-edge",
    addressModeV: "clamp-to-edge",
  });

  const REPROJECT_UNIFORM_FLOATS = 8;
  const REPROJECT_UNIFORM_BYTES = REPROJECT_UNIFORM_FLOATS * 4;

  // 32 bytes: 4 × f32 projection params + preserveAlpha flag + 3 pad floats
  const uniformBuffer = device.createBuffer({
    label: "ReprojectWebMercator Uniforms",
    size: REPROJECT_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  const entry: ReprojectCache = {
    pipeline,
    bindGroupLayout,
    sampler,
    uniformBuffer,
    uniformScratch: new Float32Array(REPROJECT_UNIFORM_FLOATS),
    batchUniformBuffers: [],
  };
  _cacheByDevice.set(device, entry);
  _trackedCaches.add(entry);
  return entry;
}

/**
 * Begin an explicit imagery reprojection command batch for `device`.
 * Subsequent `reprojectWebMercatorWebGPU` calls encode into the shared encoder
 * until `flushImageryReprojectionBatch(device)` submits once.
 */
export function beginImageryReprojectionBatch(device: GPUDevice): void {
  if (_batchByDevice.has(device)) {
    return;
  }
  _batchByDevice.set(device, {
    encoder: device.createCommandEncoder({
      label: "ReprojectWebMercator_BatchEncoder",
    }),
    slotsUsed: 0,
  });
}

/**
 * Submit any queued reprojection + mipmap passes in `device`'s active batch.
 */
export function flushImageryReprojectionBatch(device: GPUDevice): void {
  const batch = _batchByDevice.get(device);
  if (!batch) {
    return;
  }
  _batchByDevice.delete(device);
  if (batch.slotsUsed > 0) {
    device.queue.submit([batch.encoder.finish()]);
  }
}

/**
 * Reprojects a Web Mercator GPUTexture to Geographic projection.
 *
 * @param device - The GPU device
 * @param sourceTexture - The Web Mercator source texture (GPUTexture)
 * @param width - Output texture width
 * @param height - Output texture height
 * @param southLatitude - South edge latitude in radians
 * @param northLatitude - North edge latitude in radians
 * @returns The reprojected GPUTexture in Geographic projection
 */
export function reprojectWebMercatorWebGPU(
  device: GPUDevice,
  sourceTexture: GPUTexture,
  width: number,
  height: number,
  southLatitude: number,
  northLatitude: number,
  sharedEncoder?: GPUCommandEncoder,
  preserveAlpha: boolean = false,
): GPUTexture {
  const cache = ensureCache(device);

  // Compute Mercator Y bounds
  const sinSouth = Math.max(
    -0.999999,
    Math.min(0.999999, Math.sin(southLatitude)),
  );
  const southMercatorY = 0.5 * Math.log((1.0 + sinSouth) / (1.0 - sinSouth));
  const sinNorth = Math.max(
    -0.999999,
    Math.min(0.999999, Math.sin(northLatitude)),
  );
  const northMercatorY = 0.5 * Math.log((1.0 + sinNorth) / (1.0 - sinNorth));
  const oneOverMercHeight =
    1.0 / Math.max(1e-12, northMercatorY - southMercatorY);

  const activeBatch = _batchByDevice.get(device);
  let batch =
    !sharedEncoder || sharedEncoder === activeBatch?.encoder
      ? activeBatch
      : undefined;
  if (batch && !sharedEncoder && batch.slotsUsed >= MAX_REPROJECT_BATCH_SLOTS) {
    flushImageryReprojectionBatch(device);
    beginImageryReprojectionBatch(device);
    batch = _batchByDevice.get(device);
  }

  let targetUniformBuffer = cache.uniformBuffer;
  if (batch) {
    const slotIdx = batch.slotsUsed++;
    if (slotIdx > 0) {
      while (cache.batchUniformBuffers.length < slotIdx) {
        cache.batchUniformBuffers.push(
          device.createBuffer({
            label: "ReprojectWebMercator BatchUniform",
            size: 32,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
          }),
        );
      }
      targetUniformBuffer = cache.batchUniformBuffers[slotIdx - 1];
    }
  }

  // Write uniforms via pre-allocated scratch view
  const uniformData = cache.uniformScratch;
  uniformData[0] = southLatitude;
  uniformData[1] = northLatitude;
  uniformData[2] = southMercatorY;
  uniformData[3] = oneOverMercHeight;
  uniformData[4] = preserveAlpha ? 1.0 : 0.0;
  uniformData[5] = 0.0;
  uniformData[6] = 0.0;
  uniformData[7] = 0.0;
  device.queue.writeBuffer(
    targetUniformBuffer,
    0,
    uniformData as Float32Array<ArrayBuffer>,
  );

  // Allocate the output with a full mipmap chain.
  const storageBit = imageryStorageUsage(device);
  const mipLevelCount = Math.floor(Math.log2(Math.max(width, height))) + 1;
  const outputTexture = device.createTexture({
    label: "ReprojectWebMercator Output",
    size: { width, height },
    format: getOutputFormat(),
    mipLevelCount,
    usage:
      GPUTextureUsage.RENDER_ATTACHMENT |
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.COPY_SRC |
      storageBit,
  });

  // Create source texture view
  const sourceView = sourceTexture.createView({
    label: "ReprojectWebMercator SourceView",
  });

  // Create bind group for this reprojection
  const bindGroup = device.createBindGroup({
    label: "ReprojectWebMercator BindGroup",
    layout: cache.bindGroupLayout,
    entries: [
      { binding: 0, resource: { buffer: targetUniformBuffer } },
      { binding: 1, resource: sourceView },
      { binding: 2, resource: cache.sampler },
    ],
  });

  // Execute render pass targeting mip level 0; remaining mips follow in the same encoder.
  const outputView = outputTexture.createView({
    label: "ReprojectWebMercator OutputView",
    baseMipLevel: 0,
    mipLevelCount: 1,
  });

  const ownsEncoder = !sharedEncoder && !batch;
  const encoder =
    sharedEncoder ??
    batch?.encoder ??
    device.createCommandEncoder({
      label: "ReprojectWebMercator Encoder",
    });

  // Alpha clears to 1.0 rather than 0.0 so an unwritten texel cannot collapse
  // the downstream composite to zero through `tex.a * effectiveAlpha`.
  const pass = encoder.beginRenderPass({
    label: "ReprojectWebMercator RenderPass",
    colorAttachments: [
      {
        view: outputView,
        loadOp: "clear" as GPULoadOp,
        storeOp: "store" as GPUStoreOp,
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
      },
    ],
  });

  pass.setPipeline(cache.pipeline);
  pass.setBindGroup(0, bindGroup);
  pass.draw(3); // Full-screen triangle
  pass.end();

  if (mipLevelCount > 1) {
    ensureReprojectionMipmapGenerator(device).generateMipmaps(
      outputTexture,
      getOutputFormat(),
      mipLevelCount,
      encoder,
    );
  }

  if (ownsEncoder) {
    device.queue.submit([encoder.finish()]);
  }

  return outputTexture;
}

/**
 * Reprojects a Web Mercator image source (ImageBitmap, HTMLCanvasElement, etc.)
 * to Geographic projection. Handles the full pipeline: upload → reproject → return.
 *
 * The temporary source GPUTexture is destroyed after reprojection.
 *
 * @param device - The GPU device
 * @param imageSource - Source image (ImageBitmap, HTMLCanvasElement, HTMLImageElement)
 * @param width - Image width
 * @param height - Image height
 * @param southLatitude - South edge latitude in radians
 * @param northLatitude - North edge latitude in radians
 * @returns The reprojected GPUTexture in Geographic projection
 */
export function reprojectImageSourceWebGPU(
  device: GPUDevice,
  imageSource:
    ImageBitmap | HTMLCanvasElement | HTMLImageElement | OffscreenCanvas,
  width: number,
  height: number,
  southLatitude: number,
  northLatitude: number,
): GPUTexture {
  // HTMLImageElement sources must be fully decoded before WebGPU can copy
  // them. Without this guard, `copyExternalImageToTexture` throws "source is
  // not in a valid state" mid-reproject and the fresh `srcTexture` leaks.
  // Callers that pass a potentially-decoding image should catch the error and
  // retry on the next frame.
  if (
    typeof HTMLImageElement !== "undefined" &&
    imageSource instanceof HTMLImageElement
  ) {
    if (!imageSource.complete || imageSource.naturalWidth === 0) {
      throw new Error(
        "[CesiumJS:webgpu] reprojectImageSourceWebGPU: HTMLImageElement " +
          "is not fully decoded. Await img.decode() or img.complete === true " +
          "before handing the image off to the reproject pipeline.",
      );
    }
  }

  // Upload source image to a temporary GPUTexture
  const srcTexture = device.createTexture({
    label: "ReprojectWebMercator SrcUpload",
    size: { width, height },
    format: getOutputFormat(),
    usage:
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.COPY_DST |
      GPUTextureUsage.RENDER_ATTACHMENT,
  });

  device.queue.copyExternalImageToTexture(
    { source: imageSource as ImageBitmap },
    { texture: srcTexture },
    { width, height },
  );

  // Run the reprojection render pass
  const result = reprojectWebMercatorWebGPU(
    device,
    srcTexture,
    width,
    height,
    southLatitude,
    northLatitude,
  );

  // Destroy the temporary source texture
  srcTexture.destroy();

  return result;
}

/**
 * Dual-texture upload for Mercator imagery providers.
 *
 * Uploads the source image to a Mercator-projection GPUTexture with a full
 * mipmap chain, so it is directly bindable by the globe-tile pipeline for
 * tiles whose `useWebMercatorT === true`, then reprojects from that texture
 * to a Geographic-projection GPUTexture that also carries a full mip chain.
 *
 * The returned pair lets the renderer pick the projection that matches each
 * tile's `tileImagery.useWebMercatorT` flag, mirroring WebGL's
 * `imagery.textureWebMercator` / `imagery.texture` dual-texture architecture.
 *
 * Both textures are owned by the caller; both must be destroyed when the
 * imagery is evicted (or when the renderer is torn down).
 *
 * @returns `{ mercator, reprojected }` — both GPUTextures, with full mip
 *          chains. `mercator` is sampleable at Mercator-V coordinates; the
 *          reproject pass runs against it and then immediately consumes it
 *          as input — destruction is the caller's responsibility.
 */
export function uploadAndReprojectMercatorImage(
  device: GPUDevice,
  imageSource:
    ImageBitmap | HTMLCanvasElement | HTMLImageElement | OffscreenCanvas,
  width: number,
  height: number,
  southLatitude: number,
  northLatitude: number,
  preserveAlpha: boolean = false,
): { mercator: GPUTexture; reprojected: GPUTexture } {
  if (
    typeof HTMLImageElement !== "undefined" &&
    imageSource instanceof HTMLImageElement
  ) {
    if (!imageSource.complete || imageSource.naturalWidth === 0) {
      throw new Error(
        "[CesiumJS:webgpu] uploadAndReprojectMercatorImage: HTMLImageElement " +
          "is not fully decoded. Await img.decode() or img.complete === true " +
          "before handing the image off to the reproject pipeline.",
      );
    }
  }

  const mipLevelCount = Math.floor(Math.log2(Math.max(width, height))) + 1;

  const storageBit = imageryStorageUsage(device);
  // Mercator source — retained as the bindable texture for any tile whose
  // skeleton was created with `useWebMercatorT === true` (the common case
  // for mid-latitude tiles served by Bing / Esri / other Mercator
  // providers). Full mip chain so orbital-altitude sampling doesn't
  // alias level 0.
  const mercator = device.createTexture({
    label: "ImageryMercatorSource",
    size: { width, height },
    format: getOutputFormat(),
    mipLevelCount,
    usage:
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.COPY_DST |
      GPUTextureUsage.RENDER_ATTACHMENT |
      storageBit |
      // COPY_SRC for diagnostic readback (probe-source-mercator-compare).
      // No runtime cost when not exercised; adds the spec-required flag
      // for `copyTextureToBuffer` so the source pixels can be inspected.
      GPUTextureUsage.COPY_SRC,
  });

  device.queue.copyExternalImageToTexture(
    { source: imageSource as ImageBitmap },
    { texture: mercator, colorSpace: "srgb" },
    { width, height },
  );

  const batch = _batchByDevice.get(device);
  const sharedEncoder =
    batch?.encoder ??
    device.createCommandEncoder({
      label: "ImageryMercatorUploadAndReproject",
    });

  if (mipLevelCount > 1) {
    ensureReprojectionMipmapGenerator(device).generateMipmaps(
      mercator,
      getOutputFormat(),
      mipLevelCount,
      sharedEncoder,
    );
  }

  // Reproject from the Mercator texture into a Geographic-projection output on
  // the same command encoder.
  const reprojected = reprojectWebMercatorWebGPU(
    device,
    mercator,
    width,
    height,
    southLatitude,
    northLatitude,
    sharedEncoder,
    preserveAlpha,
  );

  if (!batch) {
    device.queue.submit([sharedEncoder.finish()]);
  }

  return { mercator, reprojected };
}

/**
 * Fast Mercator-only imagery upload for tiles using `useWebMercatorT === true`.
 * Uploads mip 0 via `copyExternalImageToTexture` and enqueues mipmap generation
 * onto the context's frame-owned `"TextureMipPreparation"` batch — zero
 * geographic reprojection pass, zero private `queue.submit()`, half VRAM.
 */
export function uploadMercatorImageWebGPU(
  device: GPUDevice,
  imageSource:
    ImageBitmap | HTMLCanvasElement | HTMLImageElement | OffscreenCanvas,
  width: number,
  height: number,
  mipContext?: ImageryMipQueueContext | null,
): GPUTexture {
  if (
    typeof HTMLImageElement !== "undefined" &&
    imageSource instanceof HTMLImageElement
  ) {
    if (!imageSource.complete || imageSource.naturalWidth === 0) {
      throw new Error(
        "[CesiumJS:webgpu] uploadMercatorImageWebGPU: HTMLImageElement " +
          "is not fully decoded. Await img.decode() or img.complete === true " +
          "before handing the image off to the imagery pipeline.",
      );
    }
  }

  const mipLevelCount = Math.floor(Math.log2(Math.max(width, height))) + 1;
  const storageBit = imageryStorageUsage(device);
  const mercator = device.createTexture({
    label: "ImageryMercatorSource",
    size: { width, height },
    format: getOutputFormat(),
    mipLevelCount,
    usage:
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.COPY_DST |
      GPUTextureUsage.RENDER_ATTACHMENT |
      storageBit |
      GPUTextureUsage.COPY_SRC,
  });

  try {
    device.queue.copyExternalImageToTexture(
      { source: imageSource as ImageBitmap },
      { texture: mercator, colorSpace: "srgb" },
      { width, height },
    );
  } catch (error) {
    try {
      mercator.destroy();
    } catch {
      // Preserve upload failure.
    }
    throw error;
  }

  if (mipLevelCount > 1) {
    if (
      mipContext &&
      typeof mipContext.enqueueTextureMipGeneration === "function"
    ) {
      mipContext.enqueueTextureMipGeneration(
        mercator,
        getOutputFormat(),
        mipLevelCount,
      );
    } else {
      ensureReprojectionMipmapGenerator(device).generateMipmapsAndSubmit(
        mercator,
        getOutputFormat(),
        mipLevelCount,
      );
    }
  }

  return mercator;
}

/**
 * Queue a Geographic reprojection from an already-uploaded Mercator texture
 * onto the device's per-frame preparation batch so it encodes into the single
 * `"TextureMipPreparation"` encoder in `WebGPUContext.endFrame()` (zero
 * mid-frame `queue.submit()` calls). Falls back to synchronous reprojection
 * when no `mipContext` is supplied.
 */
export function enqueueMercatorReprojectionWebGPU(
  device: GPUDevice,
  mercatorTexture: GPUTexture,
  width: number,
  height: number,
  southLatitude: number,
  northLatitude: number,
  preserveAlpha: boolean = false,
  mipContext?: ImageryMipQueueContext | null,
): GPUTexture {
  if (
    !mipContext ||
    typeof mipContext.enqueueTextureMipGeneration !== "function"
  ) {
    return reprojectWebMercatorWebGPU(
      device,
      mercatorTexture,
      width,
      height,
      southLatitude,
      northLatitude,
      undefined,
      preserveAlpha,
    );
  }

  const mipLevelCount = Math.floor(Math.log2(Math.max(width, height))) + 1;
  const storageBit = imageryStorageUsage(device);
  const outputTexture = device.createTexture({
    label: "ReprojectWebMercator Output",
    size: { width, height },
    format: getOutputFormat(),
    mipLevelCount,
    usage:
      GPUTextureUsage.RENDER_ATTACHMENT |
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.COPY_SRC |
      storageBit,
  });

  let queue = _pendingReprojectsByDevice.get(device);
  if (!queue) {
    queue = [];
    _pendingReprojectsByDevice.set(device, queue);
  }
  queue.push({
    sourceTexture: mercatorTexture,
    outputTexture,
    southLatitude,
    northLatitude,
    preserveAlpha,
  });

  if (mipLevelCount > 1) {
    mipContext.enqueueTextureMipGeneration(
      outputTexture,
      getOutputFormat(),
      mipLevelCount,
    );
  }

  return outputTexture;
}

/** Whether `device` has queued Mercator->Geographic reprojection jobs. */
export function hasPendingImageryReprojections(
  device: GPUDevice | null | undefined,
): boolean {
  if (!device) {
    return false;
  }
  const queue = _pendingReprojectsByDevice.get(device);
  return Boolean(queue && queue.length > 0);
}

/**
 * Encode all queued Mercator->Geographic reprojection passes for `device`
 * into `encoder` (mip 0 only; mipmaps follow in the same encoder's compute
 * SPD batch). Returns the drained job list so the caller can restore them
 * via `requeuePendingImageryReprojections` if submit fails.
 */
export function encodePendingImageryReprojections(
  device: GPUDevice,
  encoder: GPUCommandEncoder,
  inlineDestroyed?: WeakSet<GPUTexture>,
): PendingReprojectJob[] {
  const queue = _pendingReprojectsByDevice.get(device);
  if (!queue || queue.length === 0) {
    return [];
  }
  _pendingReprojectsByDevice.set(device, []);

  const cache = ensureCache(device);
  const encodedJobs: PendingReprojectJob[] = [];
  for (let i = 0; i < queue.length; ++i) {
    const job = queue[i];
    if (
      inlineDestroyed &&
      (inlineDestroyed.has(job.sourceTexture) ||
        inlineDestroyed.has(job.outputTexture))
    ) {
      continue;
    }
    const slotIdx = encodedJobs.length;
    let targetUniformBuffer = cache.uniformBuffer;
    if (slotIdx > 0) {
      while (cache.batchUniformBuffers.length < slotIdx) {
        cache.batchUniformBuffers.push(
          device.createBuffer({
            label: "ReprojectWebMercator BatchUniform",
            size: 32,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
          }),
        );
      }
      targetUniformBuffer = cache.batchUniformBuffers[slotIdx - 1];
    }

    const sinSouth = Math.max(
      -0.999999,
      Math.min(0.999999, Math.sin(job.southLatitude)),
    );
    const southMercatorY = 0.5 * Math.log((1.0 + sinSouth) / (1.0 - sinSouth));
    const sinNorth = Math.max(
      -0.999999,
      Math.min(0.999999, Math.sin(job.northLatitude)),
    );
    const northMercatorY = 0.5 * Math.log((1.0 + sinNorth) / (1.0 - sinNorth));
    const oneOverMercHeight =
      1.0 / Math.max(1e-12, northMercatorY - southMercatorY);

    const uniformData = cache.uniformScratch;
    uniformData[0] = job.southLatitude;
    uniformData[1] = job.northLatitude;
    uniformData[2] = southMercatorY;
    uniformData[3] = oneOverMercHeight;
    uniformData[4] = job.preserveAlpha ? 1.0 : 0.0;
    uniformData[5] = 0.0;
    uniformData[6] = 0.0;
    uniformData[7] = 0.0;
    device.queue.writeBuffer(
      targetUniformBuffer,
      0,
      uniformData as Float32Array<ArrayBuffer>,
    );

    const sourceView = job.sourceTexture.createView({
      label: "ReprojectWebMercator SourceView",
      baseMipLevel: 0,
      mipLevelCount: 1,
    });
    const bindGroup = device.createBindGroup({
      label: "ReprojectWebMercator BindGroup",
      layout: cache.bindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: targetUniformBuffer } },
        { binding: 1, resource: sourceView },
        { binding: 2, resource: cache.sampler },
      ],
    });
    const outputView = job.outputTexture.createView({
      label: "ReprojectWebMercator OutputView",
      baseMipLevel: 0,
      mipLevelCount: 1,
    });
    const pass = encoder.beginRenderPass({
      label: "ReprojectWebMercator RenderPass",
      colorAttachments: [
        {
          view: outputView,
          loadOp: "clear" as GPULoadOp,
          storeOp: "store" as GPUStoreOp,
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
        },
      ],
    });
    pass.setPipeline(cache.pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.draw(3);
    pass.end();
    encodedJobs.push(job);
  }
  return encodedJobs;
}

/** Restore drained reprojection jobs after a transactional prep encode/submit failure. */
export function requeuePendingImageryReprojections(
  device: GPUDevice,
  jobs: PendingReprojectJob[],
): void {
  if (!jobs.length) {
    return;
  }
  const current = _pendingReprojectsByDevice.get(device) ?? [];
  _pendingReprojectsByDevice.set(device, jobs.concat(current));
}

/**
 * Initialize the reprojection feature renderer.
 * Called from WebGPUFeatureRenderers registration.
 */
export function initWebGPUImageryReprojection(
  _context: CesiumGraphicsContext,
): void {
  // Cache is lazily initialized on first use — nothing to do here
}

/**
 * Destroy cached reprojection resources.
 */
export function destroyWebGPUImageryReprojectionResources(
  device?: GPUDevice,
): void {
  if (device) {
    _batchByDevice.delete(device);
    _pendingReprojectsByDevice.delete(device);
    const entry = _cacheByDevice.get(device);
    if (entry) {
      entry.uniformBuffer.destroy();
      for (const b of entry.batchUniformBuffers) {
        b.destroy();
      }
      entry.batchUniformBuffers.length = 0;
      _trackedCaches.delete(entry);
      _cacheByDevice.delete(device);
    }
    _reprojMipmapGenerators.delete(device);
    return;
  }
  for (const entry of _trackedCaches) {
    entry.uniformBuffer.destroy();
    for (const b of entry.batchUniformBuffers) {
      b.destroy();
    }
    entry.batchUniformBuffers.length = 0;
  }
  _trackedCaches.clear();
  _cacheByDevice = new WeakMap();
  _batchByDevice = new WeakMap();
  _pendingReprojectsByDevice = new WeakMap();
  _reprojMipmapGenerators = new WeakMap();
}
