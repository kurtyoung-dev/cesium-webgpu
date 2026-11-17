import { CloudInputMemory } from "./WebGPUCloudInputMemory.js";
import {
  registerCloudMemoryOwner,
  type CloudGpuResourceVisitor,
} from "./WebGPUCloudMemoryUsage.js";
import type { CloudResourceRetire } from "./WebGPUCloudWorkBudgets.js";
import type { CloudFormedNodePlan } from "./WebGPUCloudFormedNodePlan.js";
import type { CloudSpatialProxyEncoderOwner } from "./WebGPUCloudSpatialProxyTypes.js";

interface Bank {
  weights: GPUBuffer;
  domain: GPUBuffer;
  plan: CloudFormedNodePlan;
  leases: number;
  retired: boolean;
  flushing: boolean;
}
export interface CloudFormedNodeBankLease {
  readonly weights: GPUBuffer;
  readonly domain: GPUBuffer;
  current(): boolean;
  release(): void;
  retainForEncoder(
    owner: CloudSpatialProxyEncoderOwner,
    encoder: GPUCommandEncoder,
  ): boolean;
}
const retiringOwners = new Set<CloudFormedNodeBanks>();
export class CloudFormedNodeBanks {
  private readonly memory: CloudInputMemory;
  private banks: Array<Bank | null> = [null, null];
  private retired = new Set<Bank>();
  private partial = new Set<GPUBuffer>();
  private flushingPartial = new Set<GPUBuffer>();
  private disposed = false;
  private preparing = false;
  private candidate: Bank | null = null;
  constructor(
    readonly device: GPUDevice,
    retire: CloudResourceRetire,
    private readonly upload: (buffer: GPUBuffer, data: Float32Array) => void,
  ) {
    this.memory = new CloudInputMemory((resource, destroyed, failed) => {
      retiringOwners.add(this);
      retire(
        resource,
        () => {
          destroyed();
          this.prune();
          if (this.disposed && this.memory.bytes === 0) {
            retiringOwners.delete(this);
          }
        },
        failed,
      );
    });
    registerCloudMemoryOwner(device, this, "FormedNodeColumns");
  }
  get bytes(): number {
    return this.memory.bytes;
  }
  private prune(): void {
    for (const bank of this.retired) {
      if (!this.memory.owns(bank.weights) && !this.memory.owns(bank.domain)) {
        this.retired.delete(bank);
      }
    }
    for (const value of this.partial) {
      if (!this.memory.owns(value)) {
        this.partial.delete(value);
      }
    }
  }
  prepare(
    index: number,
    plan: CloudFormedNodePlan,
  ): CloudFormedNodeBankLease | null {
    if (
      this.disposed ||
      this.preparing ||
      (index !== 0 && index !== 1) ||
      plan.source.inputs.device !== this.device
    ) {
      return null;
    }
    this.preparing = true;
    const made: GPUBuffer[] = [];
    let next: Bank | null = null;
    let partialCleanupAttempted = false;
    try {
      if (!plan.current() || this.disposed) {
        return null;
      }
      const previous = this.banks[index];
      if (previous && !previous.retired && previous.plan.matches(plan)) {
        if (
          this.disposed ||
          this.banks[index] !== previous ||
          previous.retired ||
          !plan.current() ||
          this.disposed
        ) {
          return null;
        }
        return this.retain(previous);
      }
      if (this.disposed) {
        return null;
      }
      if (previous && previous.leases > 0) {
        return null;
      }
      let allocationFailed = false;
      let allocationError: unknown;
      next = this.memory.allocate(
        this.device,
        plan.weights.byteLength + plan.mipDomain.byteLength,
        (add) => {
          // Register the group before upload callbacks can dispose its owner.
          try {
            const create = (
              size: number,
              usage: GPUBufferUsageFlags,
            ): GPUBuffer => {
              const value = add(
                this.device.createBuffer({
                  label: "Cloud formed-node regional input",
                  size,
                  usage: usage | GPUBufferUsage.COPY_DST,
                }),
              );
              made.push(value);
              return value;
            };
            const weights = create(
              plan.weights.byteLength,
              GPUBufferUsage.STORAGE,
            );
            if (this.disposed) {
              return null;
            }
            const domain = create(
              plan.mipDomain.byteLength,
              GPUBufferUsage.UNIFORM,
            );
            return {
              weights,
              domain,
              plan,
              leases: 0,
              retired: false,
              flushing: false,
            };
          } catch (error) {
            allocationFailed = true;
            allocationError = error;
            return null;
          }
        },
      );
      for (const value of made) {
        if (this.memory.owns(value)) {
          this.partial.add(value);
        }
      }
      if (allocationFailed) {
        throw allocationError;
      }
      if (!next) {
        partialCleanupAttempted = true;
        this.flush([], made);
        return null;
      }
      this.candidate = next;
      for (const value of made) {
        this.partial.delete(value);
      }
      if (!this.ready(plan)) {
        this.retire(next);
        return null;
      }
      this.upload(next.weights, plan.weights);
      if (!this.ready(plan)) {
        this.retire(next);
        return null;
      }
      this.upload(next.domain, plan.mipDomain);
      if (!this.ready(plan)) {
        this.retire(next);
        return null;
      }
      this.banks[index] = null;
      if (previous) {
        this.retire(previous);
      }
      if (!this.ready(plan) || this.banks[index] !== null) {
        this.retire(next);
        return null;
      }
      this.banks[index] = next;
      this.candidate = null;
      return this.retain(next);
    } catch (error) {
      if (next) {
        if (!next.retired) {
          try {
            this.retire(next);
          } catch {
            /* The operation's original error remains observable; retirement stays retryable. */
          }
        }
      } else {
        for (const value of made) {
          if (this.memory.owns(value)) {
            this.partial.add(value);
          }
        }
        if (!partialCleanupAttempted) {
          try {
            this.flush([], made);
          } catch {
            /* Preserve the original allocation error. */
          }
        }
      }
      throw error;
    } finally {
      if (this.candidate === next) {
        this.candidate = null;
      }
      this.preparing = false;
    }
  }
  private ready(plan: CloudFormedNodePlan): boolean {
    if (this.disposed) {
      return false;
    }
    const current = plan.current();
    if (this.disposed) {
      return false;
    }
    if (!current) {
      throw new Error("Cloud formed-node source changed during upload.");
    }
    return true;
  }
  private retain(bank: Bank): CloudFormedNodeBankLease {
    bank.leases++;
    let released = false;
    const current = (): boolean => {
      if (
        released ||
        this.disposed ||
        bank.retired ||
        !this.banks.includes(bank)
      ) {
        return false;
      }
      const valid = bank.plan.current();
      return (
        valid &&
        !released &&
        !this.disposed &&
        !bank.retired &&
        this.banks.includes(bank)
      );
    };
    return Object.freeze({
      weights: bank.weights,
      domain: bank.domain,
      current,
      retainForEncoder: (
        owner: CloudSpatialProxyEncoderOwner,
        encoder: GPUCommandEncoder,
      ): boolean => {
        if (!current()) {
          return false;
        }
        const lease = this.retain(bank);
        try {
          if (
            owner.enqueueAfterCommandEncoderSubmit(encoder, () =>
              lease.release(),
            )
          ) {
            return true;
          }
        } catch {
          lease.release();
          return false;
        }
        lease.release();
        return false;
      },
      release: () => {
        if (released) {
          return;
        }
        released = true;
        bank.leases--;
        if (bank.retired && bank.leases === 0) {
          this.retire(bank);
        }
      },
    });
  }
  private retire(bank: Bank): void {
    bank.retired = true;
    this.retired.add(bank);
    if (bank.leases !== 0 || bank.flushing) {
      return;
    }
    bank.flushing = true;
    const errors: unknown[] = [];
    try {
      for (const resource of [bank.weights, bank.domain]) {
        try {
          this.memory.retire(resource);
        } catch (error) {
          errors.push(error);
        }
      }
    } finally {
      bank.flushing = false;
    }
    this.prune();
    if (errors.length) {
      throw errors[0];
    }
  }
  private flush(banks: readonly Bank[], partial: readonly GPUBuffer[]): void {
    const errors: unknown[] = [];
    for (const bank of new Set(banks)) {
      try {
        this.retire(bank);
      } catch (error) {
        errors.push(error);
      }
    }
    for (const resource of new Set(partial)) {
      if (this.flushingPartial.has(resource)) {
        continue;
      }
      this.flushingPartial.add(resource);
      try {
        this.memory.retire(resource);
      } catch (error) {
        errors.push(error);
      } finally {
        this.flushingPartial.delete(resource);
      }
    }
    this.prune();
    if (this.disposed && this.memory.bytes === 0) {
      retiringOwners.delete(this);
    }
    if (errors.length) {
      throw errors[0];
    }
  }
  retry(): void {
    this.flush([...this.retired], [...this.partial]);
  }
  visitGpuResources(visit: CloudGpuResourceVisitor): void {
    this.memory.visit((resource, pending) =>
      visit(resource, pending || this.disposed),
    );
  }
  destroy(): void {
    this.disposed = true;
    const banks = [
      ...this.retired,
      ...this.banks.filter((bank): bank is Bank => bank !== null),
      ...(this.candidate ? [this.candidate] : []),
    ];
    this.banks = [null, null];
    this.flush(banks, [...this.partial]);
  }
}
