/// <reference types="@webgpu/types" />
import { CloudInputMemory } from "./WebGPUCloudInputMemory.js";
import {
  registerCloudMemoryOwner,
  type CloudGpuResourceVisitor,
} from "./WebGPUCloudMemoryUsage.js";
import {
  configureCloudWorkBudgets,
  type CloudResourceRetire,
} from "./WebGPUCloudWorkBudgets.js";
import type { CloudSpatialProxyEncoderOwner } from "./WebGPUCloudSpatialProxyTypes.js";

interface Bank {
  texture: GPUTexture;
  view: GPUTextureView;
  material: GPUBuffer;
  build: GPUBuffer;
  leases: number;
}

const retiringOwners = new Set<CloudSpatialProxyResources>();

export function cloudSpatialProxyCoreBytes(
  width: number,
  layers: number,
  buildBytes: 32 | 48 = 32,
): number {
  if (
    ![128, 256, 512, 1024].includes(width) ||
    ![2, 3, 6].includes(layers) ||
    ![32, 48].includes(buildBytes)
  ) {
    throw new RangeError("Invalid cloud geographic target dimensions.");
  }
  let texels = 0;
  for (
    let w = width, h = width / 2;
    w >= 1;
    w = Math.floor(w / 2), h = Math.max(1, Math.floor(h / 2))
  ) {
    texels += w * h;
  }
  return texels * 16 * layers * 2 + (196 * 4 + buildBytes) * 2 + 48;
}

export class CloudSpatialProxyResources {
  private readonly memory: CloudInputMemory;
  private banks: Bank[] = [];
  private queryBuffer: GPUBuffer | null = null;
  private retired = false;
  private allocated = false;
  private budgetOwner = false;
  error: unknown;
  width = 0;
  layers = 0;
  buildBytes: 32 | 48 = 32;

  constructor(
    readonly device: GPUDevice,
    retire: CloudResourceRetire,
  ) {
    this.memory = new CloudInputMemory((resource, destroyed, failed) => {
      retiringOwners.add(this);
      retire(
        resource,
        () => {
          destroyed();
          this.finishRetirement();
        },
        failed,
      );
    });
    registerCloudMemoryOwner(device, this, "SpatialProxy");
  }

  get bytes(): number {
    return this.memory.bytes;
  }
  get query(): GPUBuffer | null {
    return this.queryBuffer;
  }
  get levels(): number {
    return this.width ? Math.log2(this.width) + 1 : 0;
  }
  get leasedFields(): number {
    return this.banks.reduce((sum, bank) => sum + bank.leases, 0);
  }

  allocate(width: number, layers: number, buildBytes: 32 | 48 = 32): boolean {
    if (
      this.retired ||
      this.allocated ||
      ![128, 256, 512, 1024].includes(width) ||
      ![2, 3, 6].includes(layers) ||
      ![32, 48].includes(buildBytes) ||
      width > this.device.limits.maxTextureDimension2D ||
      layers > this.device.limits.maxTextureArrayLayers ||
      this.device.limits.maxUniformBufferBindingSize < 784 ||
      this.device.limits.maxBufferSize < 784
    ) {
      return false;
    }
    if (!this.budgetOwner) {
      configureCloudWorkBudgets(this.device, this, true);
      this.budgetOwner = true;
    }
    try {
      const result = this.memory.allocate(
        this.device,
        cloudSpatialProxyCoreBytes(width, layers, buildBytes),
        (add) => {
          const buffer = (label: string, size: number): GPUBuffer =>
            add(
              this.device.createBuffer({
                label,
                size,
                usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
              }),
            );
          const banks = [0, 1].map((): Bank => {
            const texture = add(
              this.device.createTexture({
                label: "Cloud geographic optical hierarchy",
                size: [width, width / 2, layers],
                mipLevelCount: Math.log2(width) + 1,
                format: "rgba32float",
                usage:
                  GPUTextureUsage.TEXTURE_BINDING |
                  GPUTextureUsage.STORAGE_BINDING |
                  GPUTextureUsage.COPY_SRC,
              }),
            );
            const view = texture.createView({ dimension: "2d-array" });
            return {
              texture,
              view,
              material: buffer("Cloud geographic material", 784),
              build: buffer("Cloud geographic region", buildBytes),
              leases: 0,
            };
          });
          return { banks, query: buffer("Cloud geographic proxy frame", 48) };
        },
      );
      if (!result) {
        return false;
      }
      this.banks = result.banks;
      this.queryBuffer = result.query;
      this.width = width;
      this.layers = layers;
      this.buildBytes = buildBytes;
      this.allocated = true;
      return true;
    } catch (error) {
      this.error = error;
      this.retired = true;
      this.finishRetirement();
      return false;
    }
  }

  writable(index: number): boolean {
    return (
      !this.retired && !!this.banks[index] && this.banks[index].leases === 0
    );
  }

  field(index: number): Readonly<Omit<Bank, "leases">> | null {
    const bank = this.banks[index];
    return !this.retired && bank
      ? Object.freeze({
          texture: bank.texture,
          view: bank.view,
          material: bank.material,
          build: bank.build,
        })
      : null;
  }

  retain(index: number): (() => void) | null {
    const bank = this.banks[index];
    if (this.retired || !bank) {
      return null;
    }
    bank.leases++;
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      bank.leases--;
      this.releaseRetired();
    };
  }

  retainForEncoder(
    index: number,
    owner: CloudSpatialProxyEncoderOwner,
    encoder: GPUCommandEncoder,
  ): boolean {
    const release = this.retain(index);
    if (!release) {
      return false;
    }
    try {
      if (owner.enqueueAfterCommandEncoderSubmit(encoder, () => release())) {
        return true;
      }
    } catch {
      release();
      return false;
    }
    release();
    return false;
  }

  private releaseRetired(): void {
    if (this.retired && this.leasedFields === 0) {
      this.memory.destroy();
      this.finishRetirement();
    }
  }

  private finishRetirement(): void {
    if (this.memory.bytes === 0) {
      retiringOwners.delete(this);
      if (this.retired && this.budgetOwner) {
        configureCloudWorkBudgets(this.device, this, false);
        this.budgetOwner = false;
      }
    }
  }

  destroy(): void {
    this.retired = true;
    this.releaseRetired();
  }

  retryRetirement(): void {
    this.releaseRetired();
  }

  visitGpuResources(visit: CloudGpuResourceVisitor): void {
    this.memory.visit(visit, this.retired);
  }
}
