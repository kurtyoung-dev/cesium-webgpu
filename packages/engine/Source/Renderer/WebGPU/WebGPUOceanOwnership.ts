/// <reference types="@webgpu/types" />
/** Device simulations and per-View draw resources of the FFT ocean. @private */
import type { OceanCache, OceanDrawState } from "./WebGPUOceanComputeChain.js";
import { releaseOceanFoamLutResources } from "./WebGPUOceanFoamLut.js";
import { releaseOceanReflectionProbeResources } from "./WebGPUOceanReflectionProbe.js";
import { releaseOceanToroidalClipmapResources } from "./WebGPUOceanToroidalClipmap.js";
import {
  createEmptyOceanCache,
  createOceanDrawState,
  destroyOceanDrawHandles,
  teardownOceanCache,
} from "./WebGPUOceanLifecycle.js";
import type { WebGPUContext } from "./WebGPUContext.js";
import {
  CAMERA_UNIFORM_FLOATS,
  OCEAN_UNIFORM_FLOATS,
} from "./WebGPUOceanDrawUniforms.js";

interface OceanOwner {
  _paramsDirty?: boolean;
  _webgpuCache?: unknown;
}
interface OceanDrawBinding {
  cache: OceanCache;
  draw: OceanDrawState;
}
interface DeviceOcean {
  owner: OceanOwner;
  device: GPUDevice;
  cache: OceanCache;
  views: Map<object | string, ViewOcean>;
  primaryDrawUsed: boolean;
  contextUsers: Map<ContextOcean, number>;
}
interface ContextOcean {
  device: GPUDevice;
  views: Set<ViewOcean>;
  unsubscribe?: () => void;
}
interface ViewOcean extends OceanDrawBinding {
  overlap?: OceanDrawBinding[];
  key: object | string;
  context: ContextOcean;
  simulation: DeviceOcean;
}

const owners = new WeakMap<OceanOwner, Map<GPUDevice, DeviceOcean>>();
const contexts = new WeakMap<CesiumGraphicsContext, ContextOcean>();
const byDevice = new WeakMap<GPUDevice, Set<DeviceOcean>>();
const lostDevices = new WeakSet<GPUDevice>();

// A frame encoder can outlive a View. Keep its sample and buffers intact
// until the context reports that exact encoder submitted or was abandoned.
interface OceanUse {
  compute: boolean;
  draws: Set<OceanDrawState>;
  onRelease?: Set<() => void>;
}
const pending = new WeakMap<OceanCache, Map<GPUCommandEncoder, OceanUse>>();
const awaitingLoss = new WeakMap<GPUDevice, Set<OceanCache>>();

function finishUse(use: OceanUse): void {
  use.onRelease?.forEach((destroy) => destroy());
  use.onRelease?.clear();
}

function afterUses(
  cache: OceanCache,
  destroy: () => void,
  draw?: OceanDrawState,
): void {
  const device = cache.device;
  const uses = pending.get(cache);
  if (!device || lostDevices.has(device) || !uses?.size) {
    destroy();
    return;
  }
  // Snapshot only encoders already using these handles. A surviving sibling's
  // future frames must not postpone the release of a retired View.
  const awaiting = Array.from(uses.values()).filter(
    (use) => !draw || use.draws.has(draw),
  );
  let left = awaiting.length;
  if (left === 0) {
    destroy();
    return;
  }
  let waiting = awaitingLoss.get(device);
  if (!waiting) {
    waiting = new Set();
    awaitingLoss.set(device, waiting);
  }
  waiting.add(cache);
  const complete = () => {
    if (--left === 0) {
      destroy();
    }
  };
  for (const use of awaiting) {
    (use.onRelease ??= new Set()).add(complete);
  }
}

function retireCache(cache: OceanCache): void {
  cache.computeGeneration++;
  cache.renderPipelineGeneration++;
  afterUses(cache, () => teardownOceanCache(cache));
}

export function markOceanEncoderUse(
  binding: OceanDrawBinding,
  context: CesiumGraphicsContext,
  encoder: GPUCommandEncoder | null,
  compute: boolean,
): void {
  if (!encoder || !context.enqueueAfterCommandEncoderSubmit) {
    return;
  }
  const { cache, draw } = binding;
  let uses = pending.get(cache);
  if (!uses) {
    uses = new Map();
    pending.set(cache, uses);
  }
  const existing = uses.get(encoder);
  if (existing) {
    existing.compute ||= compute;
    existing.draws.add(draw);
    return;
  }
  const use = { compute, draws: new Set([draw]) };
  const accepted = context.enqueueAfterCommandEncoderSubmit(
    encoder,
    (submitted) => {
      uses.delete(encoder);
      if (!submitted && use.compute) {
        cache.hasValidBake = false;
        cache.paramsDirty = true;
      }
      if (!uses.size && cache.device) {
        awaitingLoss.get(cache.device)?.delete(cache);
      }
      finishUse(use);
    },
  );
  if (accepted) {
    uses.set(encoder, use);
  }
}

function conflictingUse(
  binding: OceanDrawBinding,
  encoder: GPUCommandEncoder | null,
  matches: (cache: OceanCache) => boolean,
): boolean {
  const uses = pending.get(binding.cache);
  if (!uses?.size) {
    return false;
  }
  if (!matches(binding.cache)) {
    return true;
  }
  for (const [other, use] of uses) {
    if (other !== encoder && (use.compute || use.draws.has(binding.draw))) {
      return true;
    }
  }
  return false;
}

/** Separate unordered submissions only while their mutable surfaces overlap. */
export function selectOceanDraw(
  view: ViewOcean,
  encoder: GPUCommandEncoder | null,
  matches: (cache: OceanCache) => boolean,
): OceanDrawBinding {
  if (!conflictingUse(view, encoder, matches)) {
    // After the overlap passes, release its FFT allocations on the next use.
    if (view.overlap) {
      for (const slot of view.overlap) {
        retireCache(slot.cache);
      }
      view.overlap = undefined;
    }
    return view;
  }
  const overlap = (view.overlap ??= []);
  for (const slot of overlap) {
    if (!conflictingUse(slot, encoder, matches)) {
      return slot;
    }
  }
  const cache = createEmptyOceanCache(
    new Float32Array(CAMERA_UNIFORM_FLOATS),
    new Float32Array(OCEAN_UNIFORM_FLOATS),
  );
  const slot = { cache, draw: cache };
  overlap.push(slot);
  return slot;
}

function forgetView(view: ViewOcean): void {
  view.context.views.delete(view);
  const { simulation, context } = view;
  const count = simulation.contextUsers.get(context)! - 1;
  if (count === 0) {
    simulation.contextUsers.delete(context);
  } else {
    simulation.contextUsers.set(context, count);
  }
  simulation.views.delete(view.key);
  view.draw.renderPipelineGeneration++;
  afterUses(view.cache, () => destroyOceanDrawHandles(view.draw), view.draw);
  for (const slot of view.overlap ?? []) {
    if (simulation.owner._webgpuCache === slot.cache) {
      simulation.owner._webgpuCache = simulation.cache;
    }
    retireCache(slot.cache);
  }
  view.overlap = undefined;
}

function retire(simulation: DeviceOcean): void {
  const { owner, device, cache } = simulation;
  for (const view of simulation.views.values()) {
    forgetView(view);
  }
  retireCache(cache);
  const devSet = byDevice.get(device);
  devSet?.delete(simulation);
  if (devSet && devSet.size === 0) {
    releaseOceanFoamLutResources(device);
    releaseOceanReflectionProbeResources(device);
    releaseOceanToroidalClipmapResources(device);
  }
  const devices = owners.get(owner)!;
  devices.delete(device);
  if (
    (owner._webgpuCache as OceanCache | undefined)?.device === device ||
    owner._webgpuCache === cache
  ) {
    owner._webgpuCache = devices.values().next().value?.cache;
  }
}

function release(view: ViewOcean): void {
  const simulation = view.simulation;
  forgetView(view);
  if (simulation.views.size === 0) {
    retire(simulation);
  }
}

/** A View may move while another View continues to use this device's FFT. */
export function releaseOceanViewResources(
  context: CesiumGraphicsContext,
  view: object,
): void {
  const state = contexts.get(context);
  if (state) {
    for (const entry of state.views) {
      if (entry.key === view) {
        release(entry);
      }
    }
  }
}

export function destroyOceanContextResources(
  context: CesiumGraphicsContext,
): void {
  const state = contexts.get(context);
  if (!state) {
    return;
  }
  contexts.delete(context);
  state.unsubscribe?.();
  for (const view of state.views) {
    release(view);
  }
}

export function destroyOceanOwner(owner: OceanOwner): void {
  const devices = owners.get(owner);
  if (devices) {
    for (const simulation of devices.values()) {
      retire(simulation);
    }
    owners.delete(owner);
  }
  owner._webgpuCache = undefined;
}

function trackDevice(simulation: DeviceOcean): void {
  const { device } = simulation;
  let active = byDevice.get(device);
  if (!active) {
    active = new Set();
    byDevice.set(device, active);
    device.lost?.then(() => {
      lostDevices.add(device);
      for (const cache of awaitingLoss.get(device) ?? []) {
        for (const use of pending.get(cache)?.values() ?? []) {
          finishUse(use);
        }
      }
      awaitingLoss.delete(device);
      for (const entry of byDevice.get(device)!) {
        retire(entry);
      }
    });
  }
  active.add(simulation);
}

export function getOceanViewResources(
  owner: OceanOwner,
  context: CesiumGraphicsContext,
  view: object | undefined,
): ViewOcean | undefined {
  const device = context.device;
  if (!device) {
    destroyOceanContextResources(context);
    return undefined;
  }
  let contextState = contexts.get(context);
  if (contextState && contextState.device !== device) {
    destroyOceanContextResources(context);
    contextState = undefined;
  }
  if (lostDevices.has(device)) {
    return undefined;
  }
  if (!contextState) {
    contextState = { device, views: new Set() };
    contexts.set(context, contextState);
    contextState.unsubscribe = (context as WebGPUContext).onDeviceInvalidated?.(
      () => destroyOceanContextResources(context),
    );
  }
  let devices = owners.get(owner);
  if (!devices) {
    devices = new Map();
    owners.set(owner, devices);
  }
  let simulation = devices.get(device);
  if (!simulation) {
    simulation = {
      device,
      owner,
      views: new Map(),
      primaryDrawUsed: false,
      contextUsers: new Map(),
      cache: createEmptyOceanCache(
        new Float32Array(CAMERA_UNIFORM_FLOATS),
        new Float32Array(OCEAN_UNIFORM_FLOATS),
      ),
    };
    devices.set(device, simulation);
    trackDevice(simulation);
  }
  if (owner._paramsDirty === true) {
    for (const entry of devices.values()) {
      entry.cache.paramsDirty = true;
      for (const view of entry.views.values()) {
        for (const slot of view.overlap ?? []) {
          slot.cache.paramsDirty = true;
        }
      }
    }
  }
  owner._webgpuCache = simulation.cache;
  // Scene supplies its View. Direct renderer callers may supply just the
  // stable GraphicsContext id with a fresh frame wrapper on each invocation.
  const key = view ?? context.id ?? context;
  let entry = simulation.views.get(key);
  if (entry && entry.context !== contextState && view) {
    forgetView(entry);
    entry = undefined;
  }
  if (!entry) {
    const draw = !simulation.primaryDrawUsed
      ? simulation.cache
      : createOceanDrawState(
          new Float32Array(CAMERA_UNIFORM_FLOATS),
          new Float32Array(OCEAN_UNIFORM_FLOATS),
        );
    simulation.primaryDrawUsed = true;
    entry = {
      key,
      simulation,
      cache: simulation.cache,
      context: contextState,
      draw,
    };
    simulation.views.set(key, entry);
    contextState.views.add(entry);
    const count = simulation.contextUsers.get(contextState) ?? 0;
    simulation.contextUsers.set(contextState, count + 1);
  }
  return entry;
}
