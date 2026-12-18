/// <reference types="@webgpu/types" />

export interface DeferredDestroyResource {
  destroy(): void;
}

class CloudResourceDestroyRequest {
  submitted = false;
  settled = false;
  readonly resource: DeferredDestroyResource;
  private readonly acknowledge: (success: boolean) => void;
  private readonly callbackFailed: () => void;

  // Plain fields rather than parameter properties, so Node's type stripping can
  // load this module (and every module that imports it) in the specs.
  constructor(
    resource: DeferredDestroyResource,
    acknowledge: (success: boolean) => void,
    callbackFailed: () => void,
  ) {
    this.resource = resource;
    this.acknowledge = acknowledge;
    this.callbackFailed = callbackFailed;
  }

  destroy(): void {
    if (this.settled) {
      return;
    }
    // Settle before foreign code runs: destroy and acknowledgement may reenter.
    this.settled = true;
    let success = false;
    try {
      this.resource.destroy();
      success = true;
    } catch {
      // A failed native destroy does not prove that its allocation is gone.
    }
    try {
      this.acknowledge(success);
    } catch {
      try {
        this.callbackFailed();
      } catch {
        // Diagnostics must not interrupt the remaining destruction requests.
      }
    }
  }
}

export type DeferredDestroyEntry =
  DeferredDestroyResource | CloudResourceDestroyRequest;

export function scheduleCloudResourceDestroy(
  pending: DeferredDestroyEntry[],
  resource: DeferredDestroyResource,
  acknowledge: (success: boolean) => void,
  unavailable: boolean,
  callbackFailed: () => void,
): void {
  const request = new CloudResourceDestroyRequest(
    resource,
    acknowledge,
    callbackFailed,
  );
  if (unavailable) {
    request.destroy();
  } else {
    pending.push(request);
  }
}

/**
 * Queue a GPU resource (texture or buffer) on a frame flush list, to be
 * destroyed once the work submitted with that frame has completed. When the
 * device is already unavailable the resource is destroyed at once, which is a
 * safe no-op on a lost device. No-op for a null or undefined resource.
 */
export function scheduleDeferredResourceDestroy(
  pending: DeferredDestroyEntry[],
  resource: DeferredDestroyResource | null | undefined,
  unavailable: boolean,
): void {
  if (!resource) {
    return;
  }
  if (unavailable) {
    try {
      resource.destroy();
    } catch {
      // The device is already gone; destruction must never throw during
      // eviction or teardown.
    }
    return;
  }
  pending.push(resource);
}

export function submitDeferredResourceDestroys(
  pending: DeferredDestroyEntry[],
  queue: Pick<GPUQueue, "onSubmittedWorkDone">,
): void {
  const batch: DeferredDestroyEntry[] = [];
  // Texture entries leave the queue at submit. Cloud requests stay
  // here until acknowledged so synchronous teardown can find submitted work.
  let retained = 0;
  for (const entry of pending) {
    if (entry instanceof CloudResourceDestroyRequest) {
      if (entry.settled) {
        continue;
      }
      pending[retained++] = entry;
      if (entry.submitted) {
        continue;
      }
      entry.submitted = true;
    }
    batch.push(entry);
  }
  pending.length = retained;
  if (batch.length === 0) {
    return;
  }
  const complete = (queueFailed: boolean): void => {
    for (const entry of batch) {
      // A queue rejection drops a texture entry; device teardown reclaims it.
      if (queueFailed && !(entry instanceof CloudResourceDestroyRequest)) {
        continue;
      }
      try {
        entry.destroy();
      } catch {
        // Texture destruction is best effort.
      }
    }
    for (let i = pending.length - 1; i >= 0; --i) {
      const entry = pending[i];
      if (entry instanceof CloudResourceDestroyRequest && entry.settled) {
        pending.splice(i, 1);
      }
    }
  };
  try {
    void queue.onSubmittedWorkDone().then(
      () => complete(false),
      () => complete(true),
    );
  } catch {
    complete(true);
  }
}

export function destroyDeferredResources(
  pending: DeferredDestroyEntry[] | undefined,
  cleanup: (destroy: () => void) => void,
  cloudOnly = false,
): void {
  if (!pending) {
    return;
  }
  const batch = pending.splice(0);
  for (const entry of batch) {
    if (cloudOnly && !(entry instanceof CloudResourceDestroyRequest)) {
      pending.push(entry);
      continue;
    }
    cleanup(() => entry.destroy());
  }
}

/**
 * Defer destroying a GPU resource (texture, buffer, or render target) until
 * in-flight GPU work has completed. When `pending` (such as
 * `context._pendingTextureDestroys`) is supplied, queues the resource on the
 * frame flush list; otherwise waits for `device.queue.onSubmittedWorkDone()`.
 */
export function deferResourceDestroy(
  device: GPUDevice | null | undefined,
  resource: DeferredDestroyResource | null | undefined,
  pending?: DeferredDestroyEntry[],
): void {
  if (!resource) {
    return;
  }
  if (pending) {
    pending.push(resource);
    return;
  }
  const queue = device?.queue;
  if (typeof queue?.onSubmittedWorkDone === "function") {
    try {
      const workDone = queue.onSubmittedWorkDone();
      workDone.then(
        () => {
          try {
            resource.destroy();
          } catch {
            // Destruction after submit is best effort.
          }
        },
        () => {
          // Queue rejected (likely device lost); teardown reclaims the resource.
        },
      );
      return;
    } catch {
      // Fall through to immediate best-effort cleanup.
    }
  }
  try {
    resource.destroy();
  } catch {
    // Destruction is best effort.
  }
}
