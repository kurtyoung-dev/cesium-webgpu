import {
  CloudFormedNodeBanks,
  type CloudFormedNodeBankLease,
} from "./WebGPUCloudFormedNodeBanks.js";
import {
  captureCloudFormedNodePlan,
  type CloudFormedNodePlan,
  type CloudFormedNodeOptions,
} from "./WebGPUCloudFormedNodePlan.js";
import { cloudSpatialProxyBaseRequest } from "./WebGPUCloudSpatialProxyRequest.js";
import {
  configureCloudWorkBudgets,
  type CloudResourceRetire,
} from "./WebGPUCloudWorkBudgets.js";
import { writeCloudBuffer } from "./WebGPUCloudCommands.js";
import type { CloudSpatialProxyRequest } from "./WebGPUCloudSpatialProxyTypes.js";

/** A regional column recipe witnessed before its optional publication is attached. @private */
export interface CloudFormedMomentsPublication {
  readonly plan: CloudFormedNodePlan;
  readonly domain: readonly number[];
  current(): boolean;
  matches(request: CloudSpatialProxyRequest): boolean;
  acquire(index: 0 | 1): CloudFormedNodeBankLease | null;
}

/** Owns only immutable formed-column inputs; detailed source textures retain their existing owner. @private */
export class CloudFormedMomentsOwner {
  private banks: CloudFormedNodeBanks | null = null;
  private readonly retired = new Set<CloudFormedNodeBanks>();
  private active: CloudFormedMomentsPublication | null = null;
  private serial = 0;
  private mutating = false;
  private acquiring = 0;
  private disposed = false;
  private budgetOwner = false;
  error: unknown;
  cleanupError: unknown;
  constructor(
    readonly device: GPUDevice,
    private readonly retire: CloudResourceRetire,
    private readonly changed?: () => void,
  ) {
    const lost = (): void => {
      try {
        this.destroy();
      } catch (error) {
        this.error = error;
      }
    };
    void device.lost?.then(lost, lost);
  }
  get busy(): boolean {
    return this.mutating || this.acquiring !== 0;
  }
  get bytes(): number {
    let result = this.banks?.bytes ?? 0;
    for (const owner of this.retired) {
      result += owner.bytes;
    }
    return result;
  }
  private finish(): void {
    for (const owner of this.retired) {
      if (owner.bytes === 0) {
        this.retired.delete(owner);
      }
    }
    if (!this.active && this.bytes === 0 && this.budgetOwner) {
      configureCloudWorkBudgets(this.device, this, false);
      this.budgetOwner = false;
    }
    try {
      this.changed?.();
    } catch (error) {
      this.cleanupError ??= error;
    }
  }
  private createBanks(context?: unknown): CloudFormedNodeBanks {
    return new CloudFormedNodeBanks(
      this.device,
      (resource, destroyed, failed) =>
        this.retire(
          resource,
          () => {
            try {
              destroyed();
            } finally {
              this.finish();
            }
          },
          () => {
            try {
              failed?.();
            } finally {
              this.finish();
            }
          },
        ),
      (buffer, data) => writeCloudBuffer(this.device, buffer, 0, data, context),
    );
  }
  prepare(
    request: CloudSpatialProxyRequest,
    options: CloudFormedNodeOptions,
    context?: unknown,
  ): CloudFormedMomentsPublication | null {
    if (this.disposed || this.mutating) {
      return null;
    }
    this.mutating = true;
    const serial = this.serial;
    try {
      const base = cloudSpatialProxyBaseRequest(request);
      const plan = captureCloudFormedNodePlan(base, options);
      if (!plan || this.disposed || this.serial !== serial) {
        this.deactivate();
        return null;
      }
      const active = this.active;
      if (active && active.current() && active.plan.matches(plan)) {
        if (
          !this.disposed &&
          this.active === active &&
          this.serial === serial
        ) {
          return active;
        }
        return null;
      }
      if (this.disposed || this.serial !== serial) {
        return null;
      }
      if (!this.budgetOwner) {
        configureCloudWorkBudgets(this.device, this, true);
        this.budgetOwner = true;
      }
      const banks = (this.banks ??= this.createBanks(context));
      let publication: CloudFormedMomentsPublication | null = null;
      const current = (): boolean => {
        if (
          this.disposed ||
          this.active !== publication ||
          this.banks !== banks
        ) {
          return false;
        }
        try {
          const valid = plan.current();
          return (
            valid &&
            !this.disposed &&
            this.active === publication &&
            this.banks === banks
          );
        } catch {
          return false;
        }
      };
      publication = Object.freeze({
        plan,
        domain: plan.domain,
        current,
        matches: (next: CloudSpatialProxyRequest): boolean =>
          current() &&
          plan.source.matches(cloudSpatialProxyBaseRequest(next)) &&
          current(),
        acquire: (index: 0 | 1): CloudFormedNodeBankLease | null => {
          ++this.acquiring;
          try {
            if ((index !== 0 && index !== 1) || !current()) {
              return null;
            }
            const lease = banks.prepare(index, plan);
            if (!lease) {
              return null;
            }
            if (!current() || !lease.current() || !current()) {
              lease.release();
              return null;
            }
            return lease;
          } finally {
            --this.acquiring;
            this.finish();
          }
        },
      });
      this.active = publication;
      if (!current()) {
        if (this.active === publication) {
          this.deactivate();
        }
        return null;
      }
      return publication;
    } catch (error) {
      this.error = error;
      try {
        this.deactivate();
      } catch (cleanupError) {
        this.cleanupError = cleanupError;
      }
      throw error;
    } finally {
      this.mutating = false;
      this.finish();
    }
  }
  deactivate(): void {
    ++this.serial;
    this.active = null;
    const banks = this.banks;
    this.banks = null;
    if (banks) {
      this.retired.add(banks);
      try {
        banks.destroy();
      } finally {
        this.finish();
      }
    } else {
      this.finish();
    }
  }
  retryRetirement(): void {
    let failure: unknown;
    for (const owner of this.retired) {
      try {
        owner.retry();
      } catch (error) {
        failure ??= error;
      }
    }
    this.finish();
    if (failure !== undefined) {
      throw failure;
    }
  }
  destroy(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.deactivate();
  }
}
