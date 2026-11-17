import {
  reserveCloudMemory,
  trackCloudAllocation,
  destroyCloudAllocatedResource,
  type CloudAllocationReservation,
  type CloudResourceAllocation,
  type CloudResourceRetire,
  type CloudAllocatedResource,
} from "./WebGPUCloudWorkBudgets.js";
import type { CloudGpuResourceVisitor } from "./WebGPUCloudMemoryUsage.js";

interface Entry {
  memory: CloudResourceAllocation;
  group: { remaining: number; bytes: number };
  retiring: boolean;
}

export class CloudInputMemory {
  private entries = new Map<CloudAllocatedResource, Entry>();
  private reservedBytes = 0;
  constructor(
    private readonly retireResource: CloudResourceRetire = destroyCloudAllocatedResource,
  ) {}
  get bytes(): number {
    return this.reservedBytes;
  }
  owns(resource: CloudAllocatedResource): boolean {
    return this.entries.has(resource);
  }
  add(
    resource: CloudAllocatedResource,
    reservation: CloudAllocationReservation,
  ): void {
    this.addGroup([resource], reservation);
  }
  addGroup(
    resources: CloudAllocatedResource[],
    reservation: CloudAllocationReservation,
  ): void {
    const unique = [...new Set(resources)];
    if (unique.length === 0) {
      reservation.release();
      return;
    }
    const memory = trackCloudAllocation(reservation, unique),
      group = { remaining: unique.length, bytes: reservation.bytes };
    this.reservedBytes += reservation.bytes;
    for (const resource of unique) {
      this.entries.set(resource, { memory, group, retiring: false });
    }
  }
  allocate<T>(
    device: GPUDevice,
    bytes: number,
    create: (add: <R extends CloudAllocatedResource>(resource: R) => R) => T,
  ): T | null {
    const reservation = reserveCloudMemory(device, bytes);
    if (!reservation) {
      return null;
    }
    const resources: CloudAllocatedResource[] = [];
    try {
      const value = create((resource) => {
        resources.push(resource);
        return resource;
      });
      if (resources.length) {
        this.addGroup(resources, reservation);
      } else {
        reservation.release();
      }
      return value;
    } catch (error) {
      if (resources.length) {
        this.addGroup(resources, reservation);
        for (const resource of resources) {
          this.retire(resource);
        }
      } else {
        reservation.release();
      }
      throw error;
    }
  }
  retire(resource: CloudAllocatedResource | null | undefined): void {
    if (!resource) {
      return;
    }
    const entry = this.entries.get(resource);
    if (!entry || entry.retiring) {
      return;
    }
    entry.retiring = true;
    let settled = false;
    const failed = (): boolean => {
      if (settled) {
        return false;
      }
      settled = true;
      entry.retiring = false;
      return true;
    };
    try {
      entry.memory.retire(resource, (value, destroyed, allocationFailed) =>
        this.retireResource(
          value,
          () => {
            if (settled) {
              return;
            }
            settled = true;
            destroyed();
            if (this.entries.delete(value) && --entry.group.remaining === 0) {
              this.reservedBytes -= entry.group.bytes;
            }
          },
          () => {
            if (failed()) {
              allocationFailed?.();
            }
          },
        ),
      );
    } catch (error) {
      failed();
      throw error;
    }
  }
  destroy(): void {
    const errors: unknown[] = [];
    for (const resource of this.entries.keys()) {
      try {
        this.retire(resource);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) {
      throw errors[0];
    }
  }
  visit(visit: CloudGpuResourceVisitor, retired = false): void {
    //>>includeStart('debug', pragmas.debug);
    for (const [resource, entry] of this.entries) {
      visit(resource, retired || entry.retiring);
    }
    //>>includeEnd('debug');
  }
}
