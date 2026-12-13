/// <reference types="@webgpu/types" />
/**
 * Shared per-device `r8unorm` 3D cloud shape sidecar packed from the red
 * channel of the baked 128^3 value-FBM noise texture for visible cloud marches.
 *
 * @module WebGPUCloudSampledShape
 */

import packSource from "../../Shaders/WebGPU/Compute/CloudShapeRedPack.js";
import type { CloudCache } from "./WebGPUCloudCacheTypes.js";

const EDGE = 128;
const MIP_COUNT = 8;

type SampledShapeState =
  "compiling" | "ready" | "packing" | "published" | "failed" | "retired";

const deviceShapes = new WeakMap<GPUDevice, DeviceShape>();
const watchingLoss = new WeakSet<GPUDevice>();
const lostDevices = new WeakSet<GPUDevice>();

class DeviceShape {
  pipeline?: GPUComputePipeline;
  view?: GPUTextureView;
  texture?: GPUTexture;
  users = 0;
  state: SampledShapeState = "compiling";
  private readonly device: GPUDevice;

  constructor(device: GPUDevice) {
    this.device = device;
    // Compile asynchronously after the active frame so cold draw avoids sync stalls.
    void Promise.resolve()
      .then(async () => {
        if (this.state !== "compiling") {
          return;
        }
        const module = device.createShaderModule({
          label: "CloudShapeRedPack",
          code: packSource,
        });
        const pipeline = await device.createComputePipelineAsync({
          label: "CloudShapeRedPack",
          layout: "auto",
          compute: { module, entryPoint: "packCloudShapeRed" },
        });
        if (this.state === "compiling") {
          this.pipeline = pipeline;
          this.state = "ready";
        }
      })
      .catch(() => this.fail());
  }

  fail(): void {
    if (this.state === "retired") {
      return;
    }
    this.state = "failed";
    this.view = undefined;
    this.texture?.destroy();
    this.texture = undefined;
  }

  prepare(source: GPUTexture): void {
    if (this.state !== "ready") {
      return;
    }
    this.state = "packing";
    const device = this.device;
    let staging: GPUBuffer | undefined;
    let view: GPUTextureView | undefined;
    let submitted: Promise<void> | undefined;
    device.pushErrorScope?.("out-of-memory");
    device.pushErrorScope?.("validation");
    try {
      const texture = device.createTexture({
        label: "CloudNoise_SampledShape",
        dimension: "3d",
        size: [EDGE, EDGE, EDGE],
        mipLevelCount: MIP_COUNT,
        format: "r8unorm",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      this.texture = texture;
      view = texture.createView({ dimension: "3d" });
      staging = device.createBuffer({
        label: "CloudShapeRedTransfer",
        size: 256 * EDGE * EDGE,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
      });
      const encoder = device.createCommandEncoder({
        label: "CloudShapeRedMips",
      });
      const pipeline = this.pipeline!;
      for (let level = 0; level < MIP_COUNT; ++level) {
        const width = EDGE >> level;
        const mip = source.createView({
          dimension: "3d",
          baseMipLevel: level,
          mipLevelCount: 1,
        });
        const group = device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: mip },
            { binding: 1, resource: { buffer: staging } },
          ],
        });
        const pass = encoder.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(
          Math.ceil(width / 16),
          Math.ceil(width / 4),
          Math.ceil(width / 4),
        );
        pass.end();
        encoder.copyBufferToTexture(
          { buffer: staging, bytesPerRow: 256, rowsPerImage: width },
          { texture, mipLevel: level },
          [width, width, width],
        );
      }
      device.queue.submit([encoder.finish()]);
      submitted = device.queue.onSubmittedWorkDone?.() ?? Promise.resolve();
    } catch {
      this.fail();
    } finally {
      const validation = device.popErrorScope?.() ?? Promise.resolve(null);
      const memory = device.popErrorScope?.() ?? Promise.resolve(null);
      staging?.destroy();
      void Promise.all([validation, memory, submitted])
        .then(([invalid, oom]) => {
          if (this.state !== "packing") {
            return;
          }
          if (invalid || oom || !view || !submitted) {
            this.fail();
            return;
          }
          this.view = view;
          this.state = "published";
        })
        .catch(() => this.fail());
    }
  }

  release(): void {
    if (--this.users !== 0) {
      return;
    }
    this.state = "retired";
    this.view = undefined;
    this.texture?.destroy();
    this.texture = undefined;
    if (deviceShapes.get(this.device) === this) {
      deviceShapes.delete(this.device);
    }
  }
}

export class CloudSampledShapeLease {
  private state?: DeviceShape;

  constructor(device: GPUDevice) {
    if (!watchingLoss.has(device)) {
      watchingLoss.add(device);
      void device.lost?.then?.(() => {
        lostDevices.add(device);
        deviceShapes.get(device)?.fail();
      });
    }
    let state = deviceShapes.get(device);
    if (!state) {
      state = new DeviceShape(device);
      deviceShapes.set(device, state);
    }
    state.users++;
    this.state = state;
  }

  use(
    source: GPUTexture,
    afterRender?: (() => boolean | void)[],
  ): GPUTextureView | undefined {
    const state = this.state;
    if (!state) {
      return undefined;
    }
    state.prepare(source);
    if (
      state.state === "compiling" ||
      state.state === "ready" ||
      state.state === "packing"
    ) {
      afterRender?.push(() => true);
    }
    return state.view;
  }

  destroy(): void {
    const state = this.state;
    this.state = undefined;
    state?.release();
  }
}

/** Returns the published `r8unorm` shape view for eligible visible marches. */
export function visibleCloudShapeView(
  device: GPUDevice,
  cache: CloudCache,
  original: GPUTextureView,
  enabled: boolean,
  canRetire: boolean,
  afterRender?: (() => boolean | void)[],
): GPUTextureView | undefined {
  const noise = cache.noise;
  const sourceFormat = noise?.shapeTexture?.format;
  if (
    !enabled ||
    !canRetire ||
    lostDevices.has(device) ||
    !noise ||
    noise.shapeSampleView !== original ||
    noise.shapeRes !== EDGE ||
    noise.shapeMipLevelCount !== MIP_COUNT ||
    (sourceFormat && sourceFormat !== "rgba8unorm") ||
    cache.usingStartupPreview
  ) {
    return undefined;
  }
  if (cache.executeSerial === 0) {
    afterRender?.push(() => true);
    return undefined;
  }
  cache.sampledShape ??= new CloudSampledShapeLease(device);
  return cache.sampledShape.use(noise.shapeTexture, afterRender);
}
