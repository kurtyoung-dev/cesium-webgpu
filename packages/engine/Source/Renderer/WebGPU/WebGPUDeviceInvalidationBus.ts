/**
 * Subscriber bus for device-invalidation events on a WebGPU context.
 *
 * Backs `WebGPUContext.onDeviceInvalidated` and
 * `_fireDeviceInvalidated`. The bus fires once per device-loss event, after
 * the Context-owned caches drop their stale GPU handles, giving subscribed
 * subsystems a single hook to do the same with their private caches.
 *
 * Subscriber errors are caught + logged so one failing subsystem
 * doesn't block the rest from cleaning up. The error log includes
 * the owning context's id (or "?" if unset) so multi-context setups
 * can attribute the failure.
 *
 * @module WebGPUDeviceInvalidationBus
 */

import type { WebGPUDeviceDepthConfig } from "./WebGPUDeviceDepthRegistry.js";

/**
 * Whether a cache entry built for an earlier `GPUDevice` must be rebuilt
 * against the live one.
 *
 * Device-loss recovery reuses the host objects a cache hangs from - the
 * Context, a Scene-side object, a `WeakMap` keyed on either - so a
 * presence-only guard (`if (cached)`) stays satisfied and the subsystem
 * binds handles from the dead device into new-device bind groups. Identity
 * against the live device is the check that distinguishes the two, and
 * `null` reads as "rebuild" so a first call needs no separate branch.
 *
 * Typed on the device field alone so any cache struct carrying a `device`
 * can consume it without a shared base type.
 */
export function shouldRebuildForDevice(
  cached: { device: GPUDevice } | null | undefined,
  liveDevice: GPUDevice,
): boolean {
  return (
    cached === null || cached === undefined || cached.device !== liveDevice
  );
}

/**
 * Devices whose `lost` promise has resolved.
 *
 * WebGPU publishes loss only as a promise, so nothing in the engine can ask
 * synchronously whether the device it is about to record work against is still
 * alive. Between the loss and the moment recovery publishes a replacement,
 * every producer that reads `context.device` still sees a handle that looks
 * usable, and keeps allocating against it. One shared registry lets the first
 * subsystem to observe the loss answer that question for all of them.
 *
 * A `WeakSet` holds the entry no longer than the device itself, and a
 * replacement device is simply absent from it, so the answer flips back the
 * instant recovery swaps the handle - no flag to clear and no epoch to bump.
 */
const lostDevices = new WeakSet<GPUDevice>();

/**
 * Devices that have been intentionally destroyed via `viewer.destroy()`,
 * `pool.releaseDevice()`, or observed with `device.lost` reason `"destroyed"`.
 * Tracked alongside {@link lostDevices} so synchronous teardown suppression
 * avoids logging spurious device-loss console errors for intentional shutdown.
 */
const destroyedDevices = new WeakSet<GPUDevice>();

/**
 * Devices that have failed an operation the way a dying device fails, keyed to
 * when they last did so.
 *
 * A GPU-process termination is visible to pipeline creation well before
 * `device.lost` settles: the create rejects with a non-validation error while
 * the lost promise is still pending. That rejection is the earliest signal the
 * page has, but it is a suspicion rather than a fact - a driver can reject one
 * create and stay healthy - so it expires after
 * {@link DEVICE_SUSPECT_WINDOW_MS} and any success clears it. Nothing that
 * rendering depends on may be gated on it; only speculative work.
 */
const suspectDevices = new WeakMap<GPUDevice, number>();

/**
 * How long one unexplained failure keeps a device under suspicion. Long enough
 * to cover the observed gap between the first dead-device rejection and the
 * lost promise settling, short enough that a false positive costs at most one
 * skipped round of speculative pre-cooking.
 */
export const DEVICE_SUSPECT_WINDOW_MS = 1000;

/**
 * Record that a device is gone. Called from every `device.lost` handler,
 * before any other work, so the answer is available to producers running in
 * the same task as the handler.
 */
export function markDeviceLost(device: GPUDevice | null | undefined): void {
  if (device) {
    lostDevices.add(device);
  }
}

/**
 * Whether `device` has been reported lost. A missing device reads as not
 * lost: absence of a device is a separate condition callers already test, and
 * conflating the two would make a not-yet-initialized context look broken.
 */
export function isDeviceLost(device: GPUDevice | null | undefined): boolean {
  return device !== null && device !== undefined && lostDevices.has(device);
}

/**
 * Record that a device was intentionally destroyed (not spontaneously lost).
 * Also marks the device as lost so synchronous producers stop queuing work.
 */
export function markDeviceDestroyed(
  device: GPUDevice | null | undefined,
): void {
  if (device) {
    destroyedDevices.add(device);
    lostDevices.add(device);
  }
}

/**
 * Whether `device` was intentionally destroyed.
 */
export function isDeviceDestroyed(
  device: GPUDevice | null | undefined,
): boolean {
  return (
    device !== null && device !== undefined && destroyedDevices.has(device)
  );
}

/**
 * Flag a device that just failed in a way a live device does not. Ignored once
 * the device is known lost - the stronger fact is already recorded.
 */
export function markDeviceSuspect(
  device: GPUDevice | null | undefined,
  nowMs: number = Date.now(),
): void {
  if (device && !lostDevices.has(device)) {
    suspectDevices.set(device, nowMs);
  }
}

/** Withdraw suspicion. Any successful operation on the device clears it. */
export function clearDeviceSuspect(device: GPUDevice | null | undefined): void {
  if (device) {
    suspectDevices.delete(device);
  }
}

/**
 * Whether `device` failed recently enough that speculative work should wait.
 * Expiry is evaluated on read rather than by a timer so the registry owns no
 * scheduling and a page that stops rendering leaves nothing pending.
 */
export function isDeviceSuspect(
  device: GPUDevice | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!device) {
    return false;
  }
  const since = suspectDevices.get(device);
  if (since === undefined) {
    return false;
  }
  if (nowMs - since >= DEVICE_SUSPECT_WINDOW_MS) {
    suspectDevices.delete(device);
    return false;
  }
  return true;
}

/**
 * Whether a rejected GPU operation implicates the device rather than the work
 * submitted to it. A `GPUPipelineError` with reason `"validation"` means the
 * descriptor or the shader is wrong and would fail on any device; everything
 * else - an internal pipeline error, a bare `Error` from a wire that has lost
 * its backing process - is a statement about the device.
 */
export function isDeviceFailureSignal(error: unknown): boolean {
  const reason = (error as { reason?: unknown } | null | undefined)?.reason;
  return reason !== "validation";
}

export type { WebGPUDeviceDepthConfig };

/**
 * The scene depth configuration a context resolves at initialization.
 */
export interface ResolvedSceneDepthConfig extends WebGPUDeviceDepthConfig {
  clearDepth: number;
  depthCompare: GPUCompareFunction;
  /**
   * When reverse-Z was asked for and not selected, a message naming the
   * condition that was missing; otherwise `undefined`.
   */
  notSelectedReason: string | undefined;
}

const DEFAULT_DEVICE_DEPTH_CONFIG: Readonly<WebGPUDeviceDepthConfig> =
  Object.freeze({
    depthFormat: "depth24plus-stencil8",
    reverseZ: false,
  });

/**
 * Resolves a context's scene depth configuration from its `useReverseZ`
 * option, the device's grant of `depth32float-stencil8` and whether the
 * context's uniform state can change its clip-space convention. Reverse-Z is
 * used only when all three hold; the format, clear depth and depth compare
 * then switch together. Otherwise every field is the forward-Z default:
 * `depth24plus-stencil8`, clear 1.0 and `less-equal`.
 */
export function resolveSceneDepthConfig(
  useReverseZ: boolean | undefined,
  deviceGrantsDepth32Stencil8: boolean,
  uniformStateCanFollow: boolean,
): ResolvedSceneDepthConfig {
  const reverseZ =
    useReverseZ === true &&
    deviceGrantsDepth32Stencil8 &&
    uniformStateCanFollow;
  let notSelectedReason: string | undefined;
  if (useReverseZ === true && !reverseZ) {
    notSelectedReason = `useReverseZ is set but reverse-Z was not selected: ${
      !deviceGrantsDepth32Stencil8
        ? "the device did not grant depth32float-stencil8"
        : "the uniform state cannot change its clip-space convention"
    }`;
  }
  return {
    reverseZ,
    notSelectedReason,
    depthFormat: reverseZ
      ? "depth32float-stencil8"
      : DEFAULT_DEVICE_DEPTH_CONFIG.depthFormat,
    clearDepth: reverseZ ? 0.0 : 1.0,
    depthCompare: resolveSceneDepthCompare("less-equal", reverseZ),
  };
}

/**
 * Maps a forward-Z depth value (a clear command's depth, 1.0 = far) to the
 * value the scene depth buffer stores: unchanged under forward-Z, `1 - depth`
 * under reverse-Z.
 */
export function sceneDepthFromForward(
  depth: number,
  reverseZ: boolean,
): number {
  return reverseZ ? 1.0 - depth : depth;
}

// The per-device table lives on a global symbol so that two copies of this
// module (two bundles on one page) share it. It is created on the first
// registration, so a page that never registers a configuration adds nothing
// to the global object.
const DEPTH_CONFIGS_KEY = Symbol.for("cesium.webgpu.deviceDepthConfigs");
const CONTEXT_DEPTH_CONFIGS_KEY = Symbol.for(
  "cesium.webgpu.contextDepthConfigs",
);
const ACTIVE_DEPTH_CONTEXT_KEY = Symbol.for(
  "cesium.webgpu.activeDepthContextByDevice",
);
const globalSymbolStore = globalThis as Record<PropertyKey, unknown>;

function readContextDepthConfig(
  context: object,
): Readonly<WebGPUDeviceDepthConfig> | undefined {
  const map = globalSymbolStore[CONTEXT_DEPTH_CONFIGS_KEY] as
    WeakMap<object, WebGPUDeviceDepthConfig> | undefined;
  return map?.get(context);
}

function readActiveDeviceDepthConfig(
  device: GPUDevice,
): Readonly<WebGPUDeviceDepthConfig> | undefined {
  const activeMap = globalSymbolStore[ACTIVE_DEPTH_CONTEXT_KEY] as
    WeakMap<GPUDevice, object> | undefined;
  const activeContext = activeMap?.get(device);
  return activeContext ? readContextDepthConfig(activeContext) : undefined;
}

function deviceDepthConfigs(
  create: boolean,
): WeakMap<GPUDevice, WebGPUDeviceDepthConfig> | undefined {
  let store = globalSymbolStore[DEPTH_CONFIGS_KEY] as
    WeakMap<GPUDevice, WebGPUDeviceDepthConfig> | undefined;
  if (!store && create) {
    store = new WeakMap<GPUDevice, WebGPUDeviceDepthConfig>();
    globalSymbolStore[DEPTH_CONFIGS_KEY] = store;
  }
  return store;
}

const RESOLVED_SCENE_DEPTH_STENCIL = Symbol.for(
  "cesium.webgpu.resolvedSceneDepthStencil",
);

export function registerDeviceDepthConfig(
  device: GPUDevice,
  config: WebGPUDeviceDepthConfig,
): void {
  deviceDepthConfigs(true)!.set(device, {
    depthFormat: config.depthFormat,
    reverseZ: config.reverseZ,
  });
  try {
    (device as unknown as Record<string, unknown>).__cesiumReverseZ =
      config.reverseZ === true;
  } catch {
    // Frozen mock devices remain tracked via deviceDepthConfigs WeakMap.
  }
}

/**
 * Records a context's resolved scene depth configuration for its device. A
 * shared device keeps the last configuration recorded for it, so a forward-Z
 * context overwrites a reverse-Z entry, but a forward-Z context records
 * nothing on a device that has no entry.
 */
export function recordSceneDepthConfig(
  device: GPUDevice | null | undefined,
  config: WebGPUDeviceDepthConfig,
): void {
  if (device && (config.reverseZ || isDeviceReverseZ(device))) {
    registerDeviceDepthConfig(device, config);
  }
}

export function getDeviceDepthConfig(
  deviceOrContext: GPUDevice | object | null | undefined,
): Readonly<WebGPUDeviceDepthConfig> {
  if (!deviceOrContext) {
    return DEFAULT_DEVICE_DEPTH_CONFIG;
  }
  const byContext = readContextDepthConfig(deviceOrContext);
  if (byContext) {
    return byContext;
  }
  const activeByDevice = readActiveDeviceDepthConfig(
    deviceOrContext as GPUDevice,
  );
  if (activeByDevice) {
    return activeByDevice;
  }
  return (
    deviceDepthConfigs(false)?.get(deviceOrContext as GPUDevice) ??
    DEFAULT_DEVICE_DEPTH_CONFIG
  );
}

export function getSceneDepthFormat(
  deviceOrContext: GPUDevice | object | null | undefined,
): GPUTextureFormat {
  return getDeviceDepthConfig(deviceOrContext).depthFormat;
}

export function isDeviceReverseZ(
  deviceOrContext: GPUDevice | object | null | undefined,
): boolean {
  return getDeviceDepthConfig(deviceOrContext).reverseZ;
}

export function getSceneClearDepth(
  deviceOrContext: GPUDevice | object | null | undefined,
): number {
  return isDeviceReverseZ(deviceOrContext) ? 0.0 : 1.0;
}

export function getSceneNearDepth(
  deviceOrContext: GPUDevice | object | null | undefined,
): number {
  return isDeviceReverseZ(deviceOrContext) ? 1.0 : 0.0;
}

export function getSceneFarDepth(
  deviceOrContext: GPUDevice | object | null | undefined,
): number {
  return isDeviceReverseZ(deviceOrContext) ? 0.0 : 1.0;
}

export function resolveSceneDepthCompare(
  compare: GPUCompareFunction | undefined,
  reverseZ: boolean,
): GPUCompareFunction {
  const fn: GPUCompareFunction = compare ?? "less-equal";
  if (!reverseZ) {
    return fn;
  }
  switch (fn) {
    case "less":
      return "greater";
    case "less-equal":
      return "greater-equal";
    case "greater":
      return "less";
    case "greater-equal":
      return "less-equal";
    default:
      return fn;
  }
}

export function isSceneDepthStencilResolved(
  depthStencil: GPUDepthStencilState | null | undefined,
): boolean {
  return Boolean(
    depthStencil &&
    (depthStencil as unknown as Record<PropertyKey, unknown>)[
      RESOLVED_SCENE_DEPTH_STENCIL
    ],
  );
}

export function resolveSceneDepthStencil<
  T extends GPUDepthStencilState | undefined,
>(deviceOrContext: GPUDevice | object | null | undefined, depthStencil: T): T {
  if (
    !depthStencil ||
    (depthStencil as unknown as Record<PropertyKey, unknown>)[
      RESOLVED_SCENE_DEPTH_STENCIL
    ]
  ) {
    return depthStencil;
  }
  const fmt = depthStencil.format;
  if (fmt !== "depth24plus-stencil8" && fmt !== "depth32float-stencil8") {
    return depthStencil;
  }
  const cfg = getDeviceDepthConfig(deviceOrContext);
  const nextFormat = cfg.depthFormat;
  if (!cfg.reverseZ && nextFormat === fmt) {
    return depthStencil;
  }
  const negateBias = (v: number | undefined): number | undefined =>
    v === undefined || v === 0 ? v : -v;
  return {
    ...depthStencil,
    format: nextFormat,
    depthCompare: resolveSceneDepthCompare(
      depthStencil.depthCompare,
      cfg.reverseZ,
    ),
    depthBias: cfg.reverseZ
      ? negateBias(depthStencil.depthBias)
      : depthStencil.depthBias,
    depthBiasSlopeScale: cfg.reverseZ
      ? negateBias(depthStencil.depthBiasSlopeScale)
      : depthStencil.depthBiasSlopeScale,
    depthBiasClamp: cfg.reverseZ
      ? negateBias(depthStencil.depthBiasClamp)
      : depthStencil.depthBiasClamp,
    [RESOLVED_SCENE_DEPTH_STENCIL]: true,
  } as T;
}

export class WebGPUDeviceInvalidationBus {
  private listeners = new Set<() => void>();
  private contextIdProvider: () => string | undefined;

  /**
   * @param contextIdProvider - Returns the owning context's id when
   *   called. Provided as a callable rather than a string snapshot
   *   so the bus picks up changes (e.g. id assignment after the
   *   bus is constructed during early Context init).
   */
  constructor(contextIdProvider: () => string | undefined) {
    this.contextIdProvider = contextIdProvider;
  }

  /**
   * Register a subscriber. Returns an unsubscribe function. Idempotent
   * over a given `callback` reference: a second subscribe with the
   * same callback is a no-op (Set semantics).
   */
  subscribe(callback: () => void): () => void {
    this.listeners.add(callback);
    return () => {
      this.listeners.delete(callback);
    };
  }

  /**
   * Dispatch the invalidation event to every subscriber. Individual
   * subscriber errors are caught + logged so one failing subsystem
   * doesn't block the rest from cleaning up.
   */
  fire(): void {
    for (const cb of this.listeners) {
      try {
        cb();
      } catch (e) {
        const id = this.contextIdProvider() ?? "?";
        console.error(
          `[WebGPU:ctx-${id}] Device-invalidation subscriber threw:`,
          e,
        );
      }
    }
  }

  /**
   * Number of currently-registered subscribers. Exposed for
   * diagnostics + tests; not part of the production hot path.
   */
  get size(): number {
    return this.listeners.size;
  }

  /**
   * Drop all subscribers. Used by the Context's destroy path so a
   * destroyed Context doesn't keep references to long-lived
   * subscriber closures.
   */
  clear(): void {
    this.listeners.clear();
  }
}

export default WebGPUDeviceInvalidationBus;
