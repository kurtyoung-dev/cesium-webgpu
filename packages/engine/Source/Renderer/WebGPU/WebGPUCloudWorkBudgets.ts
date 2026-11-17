import Queue from "../../Core/Queue.js";

export type CloudCompilationPriority = "first" | "quality" | "producer";
interface Job {
  sequence: number;
  optionalStarts: number;
  start(): void;
  reject(error: unknown): void;
}
export interface CloudAllocationReservation {
  readonly bytes: number;
  release(): void;
}
export type CloudAllocatedResource = GPUTexture | GPUBuffer;
export type CloudResourceRetire = (
  resource: CloudAllocatedResource,
  destroyed: () => void,
  failed?: () => void,
) => void;
export interface CloudResourceAllocation {
  readonly bytes: number;
  retire(
    resource: CloudAllocatedResource,
    callback?: CloudResourceRetire,
  ): void;
}
export function destroyCloudAllocatedResource(
  resource: CloudAllocatedResource,
  destroyed: () => void,
): void {
  resource.destroy();
  destroyed();
}
export function trackCloudAllocation(
  memory: CloudAllocationReservation,
  resources: readonly CloudAllocatedResource[],
): CloudResourceAllocation {
  const pending = new Set(resources),
    retiring = new Set<CloudAllocatedResource>();
  if (pending.size === 0) {
    memory.release();
  }
  return {
    bytes: memory.bytes,
    retire: (resource, callback = destroyCloudAllocatedResource) => {
      if (!pending.has(resource) || retiring.has(resource)) {
        return;
      }
      retiring.add(resource);
      // Scheduling retirement keeps its charge until destruction is acknowledged.
      let settled = false;
      const destroyed = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (!pending.delete(resource)) {
          return;
        }
        retiring.delete(resource);
        if (pending.size === 0) {
          memory.release();
        }
      };
      // An ACK belongs to one attempt; a failed attempt can be retried explicitly.
      const failed = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        retiring.delete(resource);
      };
      try {
        callback(resource, destroyed, failed);
      } catch (error) {
        failed();
        throw error;
      }
    },
  };
}

interface RefreshEntry {
  reference: WeakRef<object>;
  epoch: number;
}
interface RefreshWindow {
  number: number;
  epoch: number;
  used: number;
  queue: RefreshEntry[];
  identities: WeakMap<object, RefreshEntry>;
}
// Empty flow storage and the single-texel weather binding precede optional targets.
export const CLOUD_REQUIRED_INPUT_BYTES = 52;
export const CLOUD_PRODUCER_MEMORY_BYTES = 256 * 1024 * 1024;
interface Budget {
  frames: WeakMap<object, RefreshWindow>;
  refresh: RefreshWindow | null;
  reservedBytes: number;
  owners: Set<WeakRef<object>>;
  identities: WeakMap<object, WeakRef<object>>;
  queues: Record<CloudCompilationPriority, Queue>;
  active: number;
  legacyActive: number;
  optionalActive: number;
  optionalStarts: number;
  sequence: number;
  scheduled: boolean;
  lost: boolean;
  completed: number;
  failures: number;
  peakActive: number;
}
const budgets = new WeakMap<GPUDevice, Budget>();
const priorities: readonly CloudCompilationPriority[] = [
  "first",
  "quality",
  "producer",
];

function enabled(budget: Budget): boolean {
  for (const reference of budget.owners) {
    if (!reference.deref()) {
      budget.owners.delete(reference);
    }
  }
  return budget.owners.size > 0;
}

function wake(budget: Budget): void {
  if (budget.scheduled || budget.lost) {
    return;
  }
  budget.scheduled = true;
  queueMicrotask(() => {
    budget.scheduled = false;
    drain(budget);
  });
}

function track<T>(
  budget: Budget,
  priority: CloudCompilationPriority,
  create: () => Promise<T> | T,
  legacy: boolean,
): Promise<T> {
  const optional = priority !== "first";
  budget.active++;
  if (legacy) {
    budget.legacyActive++;
  }
  if (optional) {
    budget.optionalActive++;
    budget.optionalStarts++;
  }
  //>>includeStart('debug', pragmas.debug);
  budget.peakActive = Math.max(budget.peakActive, budget.active);
  //>>includeEnd('debug');
  let promise: Promise<T>;
  try {
    promise = Promise.resolve(create());
  } catch (error) {
    promise = Promise.reject(error);
  }
  const finish = (failed: boolean): void => {
    budget.active--;
    if (legacy) {
      budget.legacyActive--;
    }
    if (optional) {
      budget.optionalActive--;
    }
    //>>includeStart('debug', pragmas.debug);
    if (failed) {
      budget.failures++;
    } else {
      budget.completed++;
    }
    //>>includeEnd('debug');
    wake(budget);
  };
  // Observe settlement without changing the promise returned by the OFF path.
  void promise.then(
    () => finish(false),
    () => finish(true),
  );
  return promise;
}

function drain(budget: Budget): void {
  if (budget.lost) {
    return;
  }
  while (budget.active < 2) {
    let priority: CloudCompilationPriority = "first";
    if (budget.queues.first.length === 0) {
      // One slot remains available to useful startup and wind-preview programs.
      if (budget.optionalActive >= 1) {
        return;
      }
      const quality = budget.queues.quality.peek() as Job | undefined;
      const producer = budget.queues.producer.peek() as Job | undefined;
      if (!quality && !producer) {
        return;
      }
      priority =
        !quality ||
        (producer &&
          producer.sequence < quality.sequence &&
          budget.optionalStarts - producer.optionalStarts >= 4)
          ? "producer"
          : "quality";
    }
    const job = budget.queues[priority].dequeue() as Job;
    job.start();
  }
}

function getBudget(device: GPUDevice): Budget {
  let budget = budgets.get(device);
  if (!budget) {
    budget = {
      frames: new WeakMap(),
      refresh: null,
      reservedBytes: 0,
      owners: new Set(),
      identities: new WeakMap(),
      queues: {
        first: new Queue(),
        quality: new Queue(),
        producer: new Queue(),
      },
      active: 0,
      legacyActive: 0,
      optionalActive: 0,
      optionalStarts: 0,
      sequence: 0,
      scheduled: false,
      lost: false,
      completed: 0,
      failures: 0,
      peakActive: 0,
    };
    budgets.set(device, budget);
    const current = budget;
    void device.lost?.then(() => {
      current.lost = true;
      current.refresh = null;
      current.frames = new WeakMap();
      current.owners.clear();
      for (const priority of priorities) {
        const queue = current.queues[priority];
        while (queue.length) {
          (queue.dequeue() as Job).reject(
            new Error("Cloud pipeline admission cancelled after device loss."),
          );
        }
      }
    });
  }
  return budget;
}

export function configureCloudWorkBudgets(
  device: GPUDevice,
  owner: object,
  enable: boolean,
): void {
  const budget = enable ? getBudget(device) : budgets.get(device);
  if (!budget) {
    return;
  }
  const reference = budget.identities.get(owner);
  if (enable && !reference) {
    const created = new WeakRef(owner);
    budget.identities.set(owner, created);
    budget.owners.add(created);
  } else if (!enable && reference) {
    budget.identities.delete(owner);
    budget.owners.delete(reference);
  }
}

export function requestCloudCompilation<T>(
  device: GPUDevice,
  priority: CloudCompilationPriority,
  create: () => Promise<T> | T,
): Promise<T> {
  const budget = getBudget(device);
  if (budget.lost) {
    return Promise.reject(
      new Error("Cannot compile clouds on a lost GPUDevice."),
    );
  }
  if (!enabled(budget)) {
    // OFF still issues immediately; later ON admission must see this work.
    return track(budget, priority, create, true);
  }
  return new Promise<T>((resolve, reject) => {
    budget.queues[priority].enqueue({
      sequence: budget.sequence++,
      optionalStarts: budget.optionalStarts,
      start: () => {
        void track(budget, priority, create, false).then(resolve, reject);
      },
      reject,
    } satisfies Job);
    wake(budget);
  });
}

export function requestCloudProducerPair<T>(
  device: GPUDevice,
  create: readonly [() => Promise<T> | T, () => Promise<T> | T],
): Promise<[T, T]> {
  const budget = getBudget(device),
    [first, second] = create;
  if (!enabled(budget)) {
    return Promise.all([
      requestCloudCompilation(device, "producer", first),
      requestCloudCompilation(device, "producer", second),
    ]);
  }
  // Keep an admitted producer's prerequisites together without overlapping native calls.
  return requestCloudCompilation(device, "producer", async () => {
    const primary = await first();
    if (budget.lost) {
      throw new Error(
        "Cloud producer preparation cancelled after device loss.",
      );
    }
    return [primary, await second()] as [T, T];
  });
}

export function beginCloudWorkFrame(
  device: GPUDevice,
  scope: object,
  number: number,
): void {
  const budget = getBudget(device);
  if (!scope || !Number.isSafeInteger(number) || number < 0) {
    budget.refresh = null;
    return;
  }
  let frame = budget.frames.get(scope);
  if (!frame) {
    frame = { number, epoch: 0, used: 0, queue: [], identities: new WeakMap() };
    budget.frames.set(scope, frame);
  } else if (frame.number !== number) {
    frame.number = number;
    frame.epoch++;
    frame.used = 0;
    frame.queue = frame.queue.filter((entry) => {
      const owner = entry.reference.deref();
      if (!owner) {
        return false;
      }
      if (entry.epoch < frame!.epoch - 1) {
        frame!.identities.delete(owner);
        return false;
      }
      return true;
    });
  }
  budget.refresh = frame;
}

export function requestCloudRefresh(
  device: GPUDevice,
  owner: object,
  units: 1 | 2 = 1,
): boolean {
  const budget = getBudget(device),
    frame = budget.refresh;
  if (budget.lost || (units !== 1 && units !== 2)) {
    return false;
  }
  const limited = enabled(budget);
  if (!frame) {
    return !limited;
  }
  let entry = frame.identities.get(owner);
  if (entry) {
    entry.epoch = frame.epoch;
  }
  if (
    limited &&
    (frame.used + units > 2 ||
      (frame.queue.length > 0 && frame.queue[0] !== entry))
  ) {
    if (!entry) {
      entry = { reference: new WeakRef(owner), epoch: frame.epoch };
      frame.identities.set(owner, entry);
      frame.queue.push(entry);
    }
    return false;
  }
  if (entry) {
    frame.queue.splice(frame.queue.indexOf(entry), 1);
    frame.identities.delete(owner);
  }
  // OFF work still consumes this frame's accounting before a later ON request.
  frame.used += units;
  return true;
}

function memorySupported(budget: Budget, bytes: number): boolean {
  return (
    !budget.lost &&
    Number.isSafeInteger(bytes) &&
    bytes >= 0 &&
    (!enabled(budget) || bytes <= CLOUD_PRODUCER_MEMORY_BYTES)
  );
}

export function cloudMemoryRequestSupported(
  device: GPUDevice,
  bytes: number,
): boolean {
  return memorySupported(getBudget(device), bytes);
}

export function reserveCloudMemory(
  device: GPUDevice,
  bytes: number,
): CloudAllocationReservation | null {
  const budget = getBudget(device);
  if (
    !memorySupported(budget, bytes) ||
    !Number.isSafeInteger(budget.reservedBytes + bytes) ||
    (enabled(budget) &&
      bytes > CLOUD_PRODUCER_MEMORY_BYTES - budget.reservedBytes)
  ) {
    return null;
  }
  budget.reservedBytes += bytes;
  let live = true;
  return {
    bytes,
    release: () => {
      if (live) {
        live = false;
        budget.reservedBytes -= bytes;
      }
    },
  };
}

// A binding the cloud bind groups always declare cannot be refused by the
// producer budget: the allocation is tracked for destruction and accounting,
// but never charged against the cap, so a full budget cannot leave it unbound.
export function requiredCloudReservation(
  bytes: number,
): CloudAllocationReservation {
  return { bytes, release: () => {} };
}

export function cloudWorkBudgetStatistics(device: GPUDevice) {
  //>>includeStart('debug', pragmas.debug);
  const budget = budgets.get(device);
  if (budget) {
    return {
      enabled: enabled(budget),
      lost: budget.lost,
      active: budget.active,
      legacyActive: budget.legacyActive,
      inheritedExcess: Math.max(0, budget.active - 2),
      optionalActive: budget.optionalActive,
      queued: priorities.reduce((n, p) => n + budget.queues[p].length, 0),
      completed: budget.completed,
      failures: budget.failures,
      peakActive: budget.peakActive,
      maximumActive: 2,
      maximumOptionalActive: 1,
      scope: "asynchronous-atmospheric-cloud-pipelines",
      refreshUnits: budget.refresh?.used ?? 0,
      refreshQueued: budget.refresh?.queue.length ?? 0,
      maximumRefreshUnits: 2,
      refreshScope: "weighted-optional-cache-work-per-logical-scene-frame",
      reservedBytes: budget.reservedBytes,
      maximumReservedBytes: CLOUD_PRODUCER_MEMORY_BYTES,
      inheritedMemoryExcess: Math.max(
        0,
        budget.reservedBytes - CLOUD_PRODUCER_MEMORY_BYTES,
      ),
      memoryScope:
        "fixed-cache-families-paired-atlases-frozen-density-scene-composition-dynamic-inputs-and-cloud-attachments-and-optical-outputs-and-renderer-uniforms",
      wholeCloudMemoryComplete: false,
    };
  }
  //>>includeEnd('debug');
  return null;
}
