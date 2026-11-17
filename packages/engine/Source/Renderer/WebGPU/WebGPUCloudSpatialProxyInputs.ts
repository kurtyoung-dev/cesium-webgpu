/// <reference types="@webgpu/types" />
import { CloudInputMemory } from "./WebGPUCloudInputMemory.js";
import {
  configureCloudWorkBudgets,
  type CloudAllocatedResource,
  type CloudResourceRetire,
} from "./WebGPUCloudWorkBudgets.js";
import {
  registerCloudMemoryOwner,
  type CloudGpuResourceVisitor,
} from "./WebGPUCloudMemoryUsage.js";
import {
  CloudNoisePreparation,
  type CloudNoiseLease,
} from "./WebGPUCloudNoisePreparation.js";
import type { CloudNoiseResources } from "./WebGPUCloudNoiseResources.js";
import { captureCloudSpatialProxyRequest } from "./WebGPUCloudSpatialProxyRequest.js";
import { cloudSpatialProxyInputLayout } from "./WebGPUCloudSpatialProxyInputLayout.js";
import { CLOUD_WEATHER_MATERIAL_HEADER_BYTES } from "./WebGPUCloudWeatherMaterialLayout.js";
import { writeCloudBuffer } from "./WebGPUCloudCommands.js";
import { recordCloudUpload } from "./WebGPUCloudCommandLedger.js";
import type { CloudSpatialProxyGpuInputs } from "./WebGPUCloudSpatialProxy.js";
import type {
  CloudSpatialProxyInputs,
  CloudSpatialProxyRequest,
  CloudSpatialProxySourceSnapshot,
} from "./WebGPUCloudSpatialProxyTypes.js";

export interface CloudSpatialProxyInputSource {
  readonly noiseOwner: CloudNoisePreparation;
  readonly noise: CloudNoiseResources;
  readonly perlinWorley: boolean;
  // GPU-normalized optical outputs have no corresponding immutable CPU field.
  readonly materialCoherent?: boolean;
}

export interface OwnedCloudSpatialProxyInputs {
  readonly request: CloudSpatialProxyRequest;
  readonly gpu: CloudSpatialProxyGpuInputs;
  release(): void;
}

interface InputEpoch {
  source: CloudSpatialProxySourceSnapshot;
  inputSource: CloudSpatialProxyInputSource;
  noise: CloudNoiseLease;
  noiseReleased: boolean;
  inputs: Readonly<CloudSpatialProxyInputs>;
  gpu: CloudSpatialProxyGpuInputs;
  resources: CloudAllocatedResource[];
  references: number;
  retired: boolean;
}

const maximumInputBytes = 128 * 1024 * 1024;
const maximumEpochs = 4;
const retiringOwners = new Set<CloudSpatialProxyInputCache>();

function validNoiseTexture(texture: GPUTexture): boolean {
  const width = texture.width;
  return (
    texture.dimension === "3d" &&
    texture.format === "rgba8unorm" &&
    texture.sampleCount === 1 &&
    Number.isSafeInteger(width) &&
    width > 0 &&
    (width & (width - 1)) === 0 &&
    texture.height === width &&
    texture.depthOrArrayLayers === width &&
    texture.mipLevelCount === Math.log2(width) + 1 &&
    (texture.usage & GPUTextureUsage.TEXTURE_BINDING) !== 0
  );
}

export class CloudSpatialProxyInputCache {
  error: unknown;
  unsupportedReason: string | null = null;
  pending = false;
  private readonly memory: CloudInputMemory;
  private readonly epochs = new Set<InputEpoch>();
  private readonly orphans = new Set<CloudAllocatedResource>();
  private active: InputEpoch | null = null;
  private disposed = false;
  private budgetOwner = false;

  constructor(
    readonly device: GPUDevice,
    retire: CloudResourceRetire,
  ) {
    this.memory = new CloudInputMemory((resource, destroyed, failed) => {
      retiringOwners.add(this);
      let settled = false;
      try {
        retire(
          resource,
          () => {
            if (settled) {
              return;
            }
            settled = true;
            try {
              destroyed();
            } finally {
              this.finishRetirement();
            }
          },
          () => {
            if (settled) {
              return;
            }
            settled = true;
            try {
              failed?.();
              this.error ??= new Error(
                "Cloud geographic input retirement failed.",
              );
            } finally {
              this.finishRetirement();
            }
          },
        );
      } catch (error) {
        settled = true;
        throw error;
      }
    });
    registerCloudMemoryOwner(device, this, "SpatialProxyInputs");
    const lost = (): void => {
      try {
        this.destroy();
      } catch (error) {
        this.error = error;
      }
    };
    void device.lost?.then(lost, lost);
  }

  get bytes(): number {
    return this.memory.bytes;
  }

  private current(epoch: InputEpoch): boolean {
    try {
      return (
        !this.disposed &&
        !epoch.retired &&
        this.active === epoch &&
        epoch.source.current() === true &&
        epoch.noise.current() === true
      );
    } catch {
      return false;
    }
  }

  private retain(epoch: InputEpoch): () => void {
    if (!this.current(epoch) || epoch.references >= Number.MAX_SAFE_INTEGER) {
      throw new Error("Cloud geographic input epoch is no longer current.");
    }
    epoch.references++;
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.release(epoch);
    };
  }

  private releaseNoise(noise: CloudNoiseLease): void {
    try {
      noise.release();
    } catch (error) {
      this.error = error;
    }
  }

  private release(epoch: InputEpoch): void {
    if (epoch.references <= 0) {
      return;
    }
    epoch.references--;
    if (epoch.references !== 0) {
      return;
    }
    for (const resource of epoch.resources) {
      try {
        this.memory.retire(resource);
      } catch (error) {
        this.error = error;
      }
    }
    if (!epoch.noiseReleased) {
      epoch.noiseReleased = true;
      this.releaseNoise(epoch.noise);
    }
    this.finishRetirement();
  }

  private handle(
    epoch: InputEpoch,
    request: CloudSpatialProxyRequest,
  ): OwnedCloudSpatialProxyInputs {
    const release = this.retain(epoch);
    return Object.freeze({
      request: Object.freeze({
        inputs: epoch.inputs,
        data: request.data.slice(),
        wind: Object.freeze([...request.wind]) as readonly [
          number,
          number,
          number,
        ],
        options: Object.freeze({ ...request.options }),
      }),
      gpu: epoch.gpu,
      release,
    });
  }

  private reusable(
    epoch: InputEpoch,
    request: CloudSpatialProxyRequest,
    inputSource: CloudSpatialProxyInputSource,
  ): boolean {
    try {
      return (
        epoch.inputSource.noiseOwner === inputSource.noiseOwner &&
        epoch.inputSource.noise === inputSource.noise &&
        epoch.inputSource.perlinWorley === inputSource.perlinWorley &&
        this.current(epoch) &&
        epoch.source.matches(request)
      );
    } catch {
      return false;
    }
  }

  acquire(
    request: CloudSpatialProxyRequest,
    inputSource: CloudSpatialProxyInputSource,
    context?: unknown,
  ): OwnedCloudSpatialProxyInputs | null {
    this.pending = false;
    this.unsupportedReason = null;
    if (
      this.disposed ||
      request.inputs.device !== this.device ||
      (request.inputs.typedMaterials && inputSource.materialCoherent !== true)
    ) {
      this.deactivate();
      if (
        request.inputs.typedMaterials &&
        inputSource.materialCoherent !== true
      ) {
        this.unsupportedReason =
          "Cloud geographic inputs require coherent CPU material publications.";
      }
      return null;
    }
    const previous = this.active;
    if (previous && this.reusable(previous, request, inputSource)) {
      return this.handle(previous, request);
    }
    this.deactivate();
    let source: CloudSpatialProxySourceSnapshot | null;
    try {
      source = captureCloudSpatialProxyRequest(request);
    } catch (error) {
      this.error = error;
      return null;
    }
    if (!source) {
      return null;
    }
    const noise = inputSource.noiseOwner.retain(
      inputSource.noise,
      inputSource.perlinWorley,
    );
    if (!noise) {
      return null;
    }
    const inputs = request.inputs;
    if (
      noise.device !== this.device ||
      noise.shapeView !== inputs.shape ||
      noise.detailView !== inputs.detail ||
      noise.sampler !== inputs.noiseSampler ||
      noise.shape !== inputs.shapeKey ||
      noise.detail !== inputs.detailKey ||
      !validNoiseTexture(noise.shape) ||
      !validNoiseTexture(noise.detail)
    ) {
      this.releaseNoise(noise);
      return null;
    }
    const resources: CloudAllocatedResource[] = [];
    try {
      const layout = cloudSpatialProxyInputLayout(source.inputs);
      if (
        !Number.isSafeInteger(layout.bytes) ||
        layout.bytes <= 0 ||
        this.memory.bytes + layout.bytes > maximumInputBytes ||
        this.epochs.size >= maximumEpochs ||
        layout.images.some(
          (image) =>
            image.width > this.device.limits.maxTextureDimension2D ||
            image.height > this.device.limits.maxTextureDimension2D ||
            image.depth > this.device.limits.maxTextureArrayLayers,
        ) ||
        [layout.material?.bytes ?? 0, layout.flow?.byteLength ?? 0].some(
          (bytes) =>
            bytes > this.device.limits.maxBufferSize ||
            bytes > this.device.limits.maxStorageBufferBindingSize,
        )
      ) {
        this.pending =
          this.memory.bytes + layout.bytes > maximumInputBytes ||
          this.epochs.size >= maximumEpochs;
        this.releaseNoise(noise);
        return null;
      }
      if (!this.budgetOwner) {
        configureCloudWorkBudgets(this.device, this, true);
        this.budgetOwner = true;
      }
      const allocated = this.memory.allocate(
        this.device,
        layout.bytes,
        (add) => {
          const own = <T extends CloudAllocatedResource>(resource: T): T => {
            resources.push(resource);
            return add(resource);
          };
          const weather = layout.images.map((image) => {
            const texture = own(
              this.device.createTexture({
                label: "Cloud immutable geographic weather input",
                size: [image.width, image.height, image.depth],
                dimension: "2d",
                format: "rgba8unorm",
                usage:
                  GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
              }),
            );
            const view = texture.createView({ dimension: "2d-array" });
            let z = 0;
            for (const bytes of image.planes) {
              const layers =
                bytes.byteLength / (image.width * image.height * 4);
              try {
                this.device.queue.writeTexture(
                  { texture, origin: { x: 0, y: 0, z } },
                  bytes,
                  { bytesPerRow: image.width * 4, rowsPerImage: image.height },
                  [image.width, image.height, layers],
                );
              } catch (error) {
                recordCloudUpload(context, bytes.byteLength, false);
                throw error;
              }
              //>>includeStart('debug', pragmas.debug);
              recordCloudUpload(context, bytes.byteLength, true);
              //>>includeEnd('debug');
              z += layers;
            }
            return view;
          });
          const buffer = (label: string, size: number): GPUBuffer =>
            own(
              this.device.createBuffer({
                label,
                size,
                usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
              }),
            );
          let material: GPUBuffer | undefined;
          if (layout.material) {
            material = buffer(
              "Cloud immutable geographic material input",
              layout.material.bytes,
            );
            writeCloudBuffer(
              this.device,
              material,
              0,
              layout.material.header,
              context,
            );
            for (const part of layout.material.parts) {
              const offset =
                CLOUD_WEATHER_MATERIAL_HEADER_BYTES + part.offset * 4;
              writeCloudBuffer(
                this.device,
                material,
                offset,
                part.field.bytes,
                context,
              );
              writeCloudBuffer(
                this.device,
                material,
                offset + part.field.bytes.byteLength,
                part.footprint,
                context,
              );
            }
          }
          let flow: GPUBuffer | undefined;
          if (layout.flow) {
            flow = buffer(
              "Cloud immutable geographic flow input",
              layout.flow.byteLength,
            );
            writeCloudBuffer(this.device, flow, 0, layout.flow, context);
          }
          return { weather, material, flow };
        },
      );
      if (!allocated) {
        this.pending = true;
        this.releaseNoise(noise);
        this.finishRetirement();
        return null;
      }
      let epoch: InputEpoch | null = null;
      const published = (): InputEpoch => {
        if (!epoch) {
          throw new Error("Cloud geographic input epoch is not published yet.");
        }
        return epoch;
      };
      const ownedInputs = Object.freeze({
        ...source.inputs,
        weather: allocated.weather[0],
        previousWeather: allocated.weather[1],
        materialBuffer: allocated.material,
        current: () => this.current(published()),
      });
      const gpu = Object.freeze({
        flow: allocated.flow,
        retain: () => this.retain(published()),
        current: () => this.current(published()),
      });
      epoch = {
        source,
        inputSource: Object.freeze({ ...inputSource }),
        noise,
        noiseReleased: false,
        inputs: ownedInputs,
        gpu,
        resources,
        references: 1,
        retired: false,
      };
      this.epochs.add(epoch);
      this.active = epoch;
      if (!this.current(epoch)) {
        this.deactivate();
        return null;
      }
      return this.handle(epoch, request);
    } catch (error) {
      this.error = error;
      for (const resource of resources) {
        if (this.memory.owns(resource)) {
          this.orphans.add(resource);
          try {
            this.memory.retire(resource);
          } catch (retireError) {
            this.error = retireError;
          }
        }
      }
      this.releaseNoise(noise);
      this.finishRetirement();
      return null;
    }
  }

  deactivate(): void {
    this.pending = false;
    const epoch = this.active;
    this.active = null;
    if (!epoch) {
      return;
    }
    epoch.retired = true;
    this.release(epoch);
  }

  private finishRetirement(): void {
    for (const resource of this.orphans) {
      if (!this.memory.owns(resource)) {
        this.orphans.delete(resource);
      }
    }
    for (const epoch of this.epochs) {
      if (
        epoch.references === 0 &&
        epoch.resources.every((value) => !this.memory.owns(value))
      ) {
        this.epochs.delete(epoch);
      }
    }
    if (
      this.orphans.size ||
      [...this.epochs].some((epoch) => epoch.retired && epoch.references === 0)
    ) {
      retiringOwners.add(this);
    } else {
      retiringOwners.delete(this);
    }
    if (this.memory.bytes === 0 && this.budgetOwner) {
      configureCloudWorkBudgets(this.device, this, false);
      this.budgetOwner = false;
    }
  }

  retryRetirement(): void {
    for (const epoch of this.epochs) {
      if (epoch.references === 0) {
        for (const resource of epoch.resources) {
          try {
            this.memory.retire(resource);
          } catch (error) {
            this.error = error;
          }
        }
      }
    }
    for (const resource of this.orphans) {
      try {
        this.memory.retire(resource);
      } catch (error) {
        this.error = error;
      }
    }
    this.finishRetirement();
  }

  destroy(): void {
    this.disposed = true;
    this.deactivate();
    this.retryRetirement();
  }

  visitGpuResources(visit: CloudGpuResourceVisitor): void {
    this.memory.visit(visit, this.disposed);
  }
}
