import { CloudInputMemory } from "./WebGPUCloudInputMemory.js";
import {
  registerCloudMemoryOwner,
  type CloudGpuResourceVisitor,
} from "./WebGPUCloudMemoryUsage.js";
import {
  configureCloudWorkBudgets,
  destroyCloudAllocatedResource,
  type CloudResourceRetire,
} from "./WebGPUCloudWorkBudgets.js";
/// <reference types="@webgpu/types" />
import DensityDomain from "../../Shaders/WebGPU/Environment/CloudDensityDomain.js";
import DensityFormation from "../../Shaders/WebGPU/Environment/CloudDensityFormation.js";
import DensityMomentsBake from "../../Shaders/WebGPU/Compute/CloudDensityMomentsBake.js";

import type {
  CloudFormedMomentsOwner,
  CloudFormedMomentsPublication,
} from "./WebGPUCloudFormedMoments.js";
import type { CloudFormedNodeOptions } from "./WebGPUCloudFormedNodePlan.js";
import type { CloudSpatialProxyRequest } from "./WebGPUCloudSpatialProxyTypes.js";

/**
 * The formed-moments owner class, supplied by the spatial-proxy root adapter so
 * that no formed module is evaluated while the spatial dials are off.
 * @private
 */
export type CloudFormedMomentsOwnerClass = new (
  device: GPUDevice,
  retire: CloudResourceRetire,
  changed?: () => void,
) => CloudFormedMomentsOwner;

const retiringScalarOwners = new Set<CloudDensityMomentsResources>();

export class CloudDensityMomentsResources {
  private readonly scalarMemory: CloudInputMemory;
  private scalarBudgetOwner = false;
  private scalarAbandoned = false;
  private scalarPreparing = false;
  retirementError: unknown;
  private formedOwner: CloudFormedMomentsOwner | null = null;
  readonly device: GPUDevice;
  view: GPUTextureView | null = null;
  texture: GPUTexture | null = null;
  bakeCount = 0;
  disposed = false;
  failed = false;
  private pending = false;
  private layout: GPUBindGroupLayout | null = null;
  private pipelines: GPUComputePipeline[] | null = null;
  private parameters: GPUBuffer | null = null;
  private samples: GPUBuffer | null = null;
  private shape: GPUTextureView | null = null;
  private detail: GPUTextureView | null = null;
  private sampler: GPUSampler | null = null;
  private puffSize = NaN;

  constructor(
    device: GPUDevice,
    private readonly retireFormed?: CloudResourceRetire,
    private readonly changed?: () => void,
    private readonly formedOwnerClass?: CloudFormedMomentsOwnerClass,
  ) {
    this.device = device;
    this.scalarMemory = new CloudInputMemory((resource, destroyed, failed) => {
      retiringScalarOwners.add(this);
      (this.retireFormed ?? destroyCloudAllocatedResource)(
        resource,
        () => {
          try {
            destroyed();
          } finally {
            this.finishScalarRetirement();
          }
        },
        () => {
          try {
            failed?.();
          } finally {
            this.finishScalarRetirement();
          }
        },
      );
    });
    registerCloudMemoryOwner(device, this, "ScalarDensityMoments");
  }

  /** Prepares a typed regional recipe without reinterpreting the scalar noise LUT. @private */
  prepareFormed(
    request: CloudSpatialProxyRequest,
    options: CloudFormedNodeOptions,
    context?: unknown,
  ): CloudFormedMomentsPublication | null {
    if (this.disposed || !this.retireFormed || !this.formedOwnerClass) {
      return null;
    }
    this.formedOwner ??= new this.formedOwnerClass(
      this.device,
      this.retireFormed,
      this.changed,
    );
    return this.formedOwner.prepare(request, options, context);
  }
  get formedBytes(): number {
    return this.formedOwner?.bytes ?? 0;
  }
  deactivateFormed(): void {
    this.formedOwner?.deactivate();
  }
  retryFormedRetirement(): void {
    this.formedOwner?.retryRetirement();
  }

  prepare(
    shape: GPUTextureView,
    detail: GPUTextureView,
    sampler: GPUSampler,
    puffSize: number,
  ): GPUTextureView | null {
    if (this.disposed || this.failed || this.scalarPreparing) {
      return null;
    }
    if (!this.pipelines) {
      if (!this.pending) {
        this.requestPipelines();
      }
      return null;
    }
    if (
      this.shape === shape &&
      this.detail === detail &&
      this.sampler === sampler &&
      this.puffSize === puffSize
    ) {
      return this.view;
    }
    this.scalarPreparing = true;
    let operationFailed = false;
    try {
      const device = this.device;
      const pipelines = this.pipelines!;
      if (!this.prepareScalarResources()) {
        return null;
      }
      device.queue.writeBuffer(
        this.parameters!,
        0,
        new Float32Array([puffSize, 0, 0, 0, 0, 0, 0, 0]),
      );
      if (this.disposed) {
        return null;
      }
      const group = device.createBindGroup({
        layout: this.layout!,
        entries: [
          { binding: 0, resource: shape },
          { binding: 1, resource: detail },
          { binding: 2, resource: sampler },
          { binding: 3, resource: { buffer: this.parameters! } },
          { binding: 4, resource: { buffer: this.samples! } },
          { binding: 5, resource: this.view! },
        ],
      });
      if (this.disposed) {
        return null;
      }
      const encoder = device.createCommandEncoder({
        label: "Cloud density statistics",
      });
      if (this.disposed) {
        return null;
      }
      const samplePass = encoder.beginComputePass({
        label: "Cloud density distribution",
      });
      samplePass.setPipeline(pipelines[0]);
      samplePass.setBindGroup(0, group);
      samplePass.dispatchWorkgroups(2);
      samplePass.end();
      const momentPass = encoder.beginComputePass({
        label: "Cloud formed-density moments",
      });
      momentPass.setPipeline(pipelines[1]);
      momentPass.setBindGroup(0, group);
      momentPass.dispatchWorkgroups(8, 4, 4);
      momentPass.end();
      if (this.disposed) {
        return null;
      }
      const commands = encoder.finish();
      if (this.disposed) {
        return null;
      }
      device.queue.submit([commands]);
      if (this.disposed) {
        return null;
      }
      this.shape = shape;
      this.detail = detail;
      this.sampler = sampler;
      this.puffSize = puffSize;
      this.bakeCount++;
      return this.view;
    } catch (error) {
      operationFailed = true;
      throw error;
    } finally {
      this.scalarPreparing = false;
      if (this.disposed || this.scalarAbandoned) {
        this.retireScalarMemory(operationFailed);
      }
    }
  }

  private retireScalarMemory(operationFailed: boolean): void {
    try {
      this.scalarMemory.destroy();
    } catch (error) {
      this.retirementError = error;
      if (!operationFailed) {
        throw error;
      }
    } finally {
      this.finishScalarRetirement();
    }
  }

  get retainedForRetirement(): boolean {
    return (
      this.disposed &&
      (this.scalarPreparing ||
        this.bytes !== 0 ||
        this.formedOwner?.busy === true)
    );
  }
  get scalarBytes(): number {
    return this.scalarMemory.bytes;
  }
  get bytes(): number {
    return this.scalarBytes + this.formedBytes;
  }
  private finishScalarRetirement(): void {
    if (this.scalarMemory.bytes !== 0) {
      try {
        this.changed?.();
      } catch (error) {
        this.retirementError ??= error;
      }
      return;
    }
    retiringScalarOwners.delete(this);
    if (!this.disposed) {
      this.scalarAbandoned = false;
    }
    if (
      this.scalarBudgetOwner &&
      (this.disposed || this.scalarAbandoned || !this.texture)
    ) {
      configureCloudWorkBudgets(this.device, this, false);
      this.scalarBudgetOwner = false;
    }
    try {
      this.changed?.();
    } catch (error) {
      this.retirementError ??= error;
    }
  }
  private prepareScalarResources(): boolean {
    if (this.disposed || this.scalarAbandoned) {
      return false;
    }
    if (this.texture && this.view && this.parameters && this.samples) {
      return true;
    }
    if (!this.scalarBudgetOwner) {
      configureCloudWorkBudgets(this.device, this, true);
      this.scalarBudgetOwner = true;
    }
    let creationError: unknown,
      creationFailed = false;
    const resources = this.scalarMemory.allocate(
      this.device,
      32 * 16 * 16 * 8 + 32 + 128 * 8,
      (add) => {
        try {
          const texture = add(
            this.device.createTexture({
              label: "Cloud formed-density moments",
              size: [32, 16, 16],
              dimension: "3d",
              format: "rgba16float",
              usage:
                GPUTextureUsage.STORAGE_BINDING |
                GPUTextureUsage.TEXTURE_BINDING,
            }),
          );
          if (this.disposed) {
            return null;
          }
          const parameters = add(
            this.device.createBuffer({
              label: "Cloud density statistics parameters",
              size: 32,
              usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
            }),
          );
          if (this.disposed) {
            return null;
          }
          const samples = add(
            this.device.createBuffer({
              label: "Cloud density distribution",
              size: 128 * 8,
              usage: GPUBufferUsage.STORAGE,
            }),
          );
          return { texture, parameters, samples };
        } catch (error) {
          creationFailed = true;
          creationError = error;
          return null;
        }
      },
    );
    if (!resources || this.disposed || creationFailed) {
      if (this.scalarMemory.bytes !== 0) {
        this.scalarAbandoned = true;
        try {
          this.scalarMemory.destroy();
        } catch (error) {
          if (!creationFailed) {
            throw error;
          }
        }
      }
      this.finishScalarRetirement();
      if (creationFailed) {
        throw creationError;
      }
      return false;
    }
    try {
      const view = resources.texture.createView({ dimension: "3d" });
      if (this.disposed) {
        this.scalarAbandoned = true;
        this.scalarMemory.destroy();
        return false;
      }
      this.texture = resources.texture;
      this.view = view;
      this.parameters = resources.parameters;
      this.samples = resources.samples;
      return true;
    } catch (error) {
      this.scalarAbandoned = true;
      try {
        this.scalarMemory.destroy();
      } catch {
        /* The original allocation or view failure remains observable. */
      }
      throw error;
    }
  }
  retryRetirement(): void {
    let failure: unknown;
    if (this.disposed || this.scalarAbandoned) {
      try {
        this.scalarMemory.destroy();
      } catch (error) {
        failure = error;
      }
    }
    try {
      this.retryFormedRetirement();
    } catch (error) {
      failure ??= error;
    }
    this.finishScalarRetirement();
    if (failure !== undefined) {
      throw failure;
    }
  }
  static retryRetired(device?: GPUDevice): number {
    let failure: unknown;
    for (const owner of [...retiringScalarOwners]) {
      if (!device || owner.device === device) {
        try {
          owner.retryRetirement();
        } catch (error) {
          failure ??= error;
        }
      }
    }
    if (failure !== undefined) {
      throw failure;
    }
    return [...retiringScalarOwners].filter(
      (owner) => !device || owner.device === device,
    ).length;
  }
  visitGpuResources(visit: CloudGpuResourceVisitor): void {
    this.scalarMemory.visit(visit, this.disposed || this.scalarAbandoned);
  }
  private requestPipelines(): void {
    const device = this.device;
    this.pending = true;
    this.layout = device.createBindGroupLayout({
      label: "Cloud density statistics layout",
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          texture: { viewDimension: "3d" },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          texture: { viewDimension: "3d" },
        },
        {
          binding: 2,
          visibility: GPUShaderStage.COMPUTE,
          sampler: { type: "filtering" },
        },
        {
          binding: 3,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "uniform" },
        },
        {
          binding: 4,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "storage" },
        },
        {
          binding: 5,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: {
            access: "write-only",
            format: "rgba16float",
            viewDimension: "3d",
          },
        },
      ],
    });
    const layout = device.createPipelineLayout({
      bindGroupLayouts: [this.layout],
    });
    const module = device.createShaderModule({
      label: "Cloud density statistics",
      code: [DensityDomain, DensityFormation, DensityMomentsBake].join("\n"),
    });
    void Promise.all([
      device.createComputePipelineAsync({
        label: "Cloud density distribution",
        layout,
        compute: { module, entryPoint: "sampleCloudDensityDistribution" },
      }),
      device.createComputePipelineAsync({
        label: "Cloud formed-density moments",
        layout,
        compute: { module, entryPoint: "bakeCloudDensityMoments" },
      }),
    ]).then(
      (pipelines) => {
        if (!this.disposed) {
          this.pipelines = pipelines;
        }
      },
      (error: unknown) => {
        if (!this.disposed) {
          this.failed = true;
          console.error(
            "Cloud density statistics pipeline creation failed.",
            error,
          );
        }
      },
    );
  }

  destroy(): void {
    this.disposed = true;
    this.scalarAbandoned = true;
    this.texture = null;
    this.view = null;
    this.parameters = null;
    this.samples = null;
    this.pipelines = null;
    this.layout = null;
    this.shape = null;
    this.detail = null;
    this.sampler = null;
    let failure: unknown;
    if (this.scalarPreparing) {
      retiringScalarOwners.add(this);
    } else {
      try {
        this.scalarMemory.destroy();
      } catch (error) {
        failure = error;
      }
    }
    try {
      this.formedOwner?.destroy();
    } catch (error) {
      failure ??= error;
    }
    this.finishScalarRetirement();
    if (failure !== undefined) {
      throw failure;
    }
  }
}
