import { CloudDensityMomentsResources } from "./WebGPUCloudDensityMoments.js";
import { CloudFormedMomentsOwner } from "./WebGPUCloudFormedMoments.js";
import {
  cloudFormedNodeRequestSupported,
  type CloudFormedNodeOptions,
} from "./WebGPUCloudFormedNodePlan.js";
import { cloudSpatialProxyUnsupportedRequest } from "./WebGPUCloudSpatialProxyRootOptions.js";
import {
  CloudSpatialProxyInputCache,
  type CloudSpatialProxyInputSource,
} from "./WebGPUCloudSpatialProxyInputs.js";
import {
  CloudSpatialProxy,
  type CloudSpatialProxyGpuInputs,
} from "./WebGPUCloudSpatialProxy.js";
import {
  CloudSpatialProxyView,
  type CloudSpatialProxyViewBinding,
} from "./WebGPUCloudSpatialProxyView.js";
import {
  cloudSpatialProxyConsumerProgram,
  type CloudSpatialProxyConsumerProgram,
} from "./WebGPUCloudSpatialProxyConsumerProgram.js";
import type { CloudSpatialProxyReaderOptions } from "./WebGPUCloudSpatialProxyQuery.js";
import type {
  CloudSpatialProxyRequest,
  CloudSpatialProxyEncoderOwner,
} from "./WebGPUCloudSpatialProxyTypes.js";
import type { CloudResourceRetire } from "./WebGPUCloudWorkBudgets.js";
import { cloudGpuResourceBytes } from "./WebGPUCloudMemoryUsage.js";
const retiringRoots = new Set<CloudSpatialProxyRootAdapter>();
type RootContext = NonNullable<Parameters<CloudSpatialProxy["prepare"]>[3]> &
  CloudSpatialProxyEncoderOwner;
export interface RootSpatialCapture {
  readonly request: CloudSpatialProxyRequest;
  readonly noise: CloudSpatialProxyInputSource;
  readonly frame: { readonly scope: object; readonly number: number };
  readonly viewKey: object;
  readonly context: RootContext;
  encoderCurrent(encoder: GPUCommandEncoder): boolean;
}
export interface RootSpatialCandidate {
  readonly request: CloudSpatialProxyRequest;
  readonly gpu: CloudSpatialProxyGpuInputs;
  readonly program: CloudSpatialProxyConsumerProgram;
  current(): boolean;
  binding(
    owner: CloudSpatialProxyEncoderOwner,
    encoder: GPUCommandEncoder,
  ): CloudSpatialProxyViewBinding | null;
}
/** Owns optional producer inputs and per-view readers independently of frame leases. @private */
export class CloudSpatialProxyRootAdapter {
  readonly inputs: CloudSpatialProxyInputCache;
  readonly producer: CloudSpatialProxy;
  readonly moments: CloudDensityMomentsResources;
  private readonly readers = new Map<object, CloudSpatialProxyView>();
  private readonly retiredReaders = new Set<CloudSpatialProxyView>();
  private last: {
    capture: RootSpatialCapture;
    request: CloudSpatialProxyRequest;
    gpu: CloudSpatialProxyGpuInputs;
  } | null = null;
  private disposed = false;
  private serial = 0;
  private mutationDepth = 0;
  private cancellationFailure: unknown;
  /** Last child failure raised while cancelling a rejected preparation. */
  get cancellationError(): unknown {
    return this.cancellationFailure;
  }
  private cancelAfterFailure(error: unknown): never {
    this.cancellationFailure = undefined;
    try {
      this.deactivate();
    } catch (cleanupError) {
      this.cancellationFailure = cleanupError;
    }
    throw error;
  }
  private readonly retire: CloudResourceRetire;
  private readonly retiredNative = new Map<
    GPUTexture | GPUBuffer,
    { bytes: number }
  >();
  get retirementBytes(): number {
    let bytes = 0;
    for (const entry of this.retiredNative.values()) {
      bytes += entry.bytes;
    }
    return bytes;
  }
  get retainedForRetirement(): boolean {
    return retiringRoots.has(this);
  }
  constructor(
    readonly device: GPUDevice,
    retire: CloudResourceRetire,
  ) {
    this.retire = (resource, destroyed, failed) => {
      const entry = {
        bytes:
          this.retiredNative.get(resource)?.bytes ??
          cloudGpuResourceBytes(resource),
      };
      this.retiredNative.set(resource, entry);
      if (this.disposed) {
        retiringRoots.add(this);
      }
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
              if (this.retiredNative.get(resource) === entry) {
                this.retiredNative.delete(resource);
              }
              this.prune();
            }
          },
          () => {
            if (settled) {
              return;
            }
            settled = true;
            failed?.();
          },
        );
      } catch (error) {
        settled = true;
        throw error;
      }
    };
    this.inputs = new CloudSpatialProxyInputCache(device, this.retire);
    this.producer = new CloudSpatialProxy(device, this.retire);
    this.moments = new CloudDensityMomentsResources(
      device,
      this.retire,
      () => this.prune(),
      CloudFormedMomentsOwner,
    );
  }
  get needsFrame(): boolean {
    return !this.disposed && (this.inputs.pending || this.producer.needsFrame);
  }
  get retiredViewBytes(): number {
    let bytes = 0;
    for (const reader of this.retiredReaders) {
      bytes += reader.bytes;
    }
    return bytes;
  }
  private prune(): void {
    for (const reader of this.retiredReaders) {
      if (reader.bytes === 0) {
        this.retiredReaders.delete(reader);
      }
    }
    if (
      this.disposed &&
      this.mutationDepth === 0 &&
      this.inputs.bytes === 0 &&
      this.moments.bytes === 0 &&
      !this.moments.retainedForRetirement &&
      this.retiredViewBytes === 0 &&
      this.retiredNative.size === 0
    ) {
      retiringRoots.delete(this);
    }
  }
  prepare(capture: RootSpatialCapture): RootSpatialCandidate | null {
    if (this.mutationDepth !== 0) {
      return null;
    }
    ++this.mutationDepth;
    try {
      return this.prepareCurrent(capture);
    } finally {
      --this.mutationDepth;
      this.prune();
    }
  }
  private prepareCurrent(
    capture: RootSpatialCapture,
  ): RootSpatialCandidate | null {
    if (this.disposed) {
      return null;
    }
    const options = capture.request.options as CloudSpatialProxyReaderOptions;
    if (
      cloudSpatialProxyUnsupportedRequest(options) ||
      capture.request.inputs.device !== this.device ||
      (options.cloudSpatialHlod !== true &&
        options.cloudSpatialImpostor !== true)
    ) {
      this.deactivate();
      return null;
    }
    const formed = options.cloudSpatialProxyFormedMoments === true;
    let formedOptions: CloudFormedNodeOptions | null = null;
    if (formed) {
      // Refuse before any input resource is acquired: the formed route draws
      // nothing for a request its plan cannot serve, so it must not charge
      // input copies or enable the device work budget for one.
      const domain = options.cloudSpatialProxyFormedDomain;
      formedOptions =
        domain && cloudFormedNodeRequestSupported(capture.request, { domain })
          ? { domain }
          : null;
      if (!formedOptions) {
        this.deactivate();
        return null;
      }
    }
    let program: CloudSpatialProxyConsumerProgram | null = null;
    if (!formed) {
      this.moments.deactivateFormed();
      try {
        program = cloudSpatialProxyConsumerProgram(capture.request, options);
      } catch (error) {
        this.cancelAfterFailure(error);
      }
      if (!program) {
        this.deactivate();
        return null;
      }
    }
    let owned: ReturnType<CloudSpatialProxyInputCache["acquire"]>;
    try {
      owned = this.inputs.acquire(
        capture.request,
        capture.noise,
        capture.context,
      );
    } catch (error) {
      this.deactivate();
      throw error;
    }
    if (!owned) {
      this.deactivate();
      return null;
    }
    try {
      let request = owned.request;
      if (formedOptions) {
        const publication = this.moments.prepareFormed(
          request,
          formedOptions,
          capture.context,
        );
        if (!publication) {
          this.deactivate();
          return null;
        }
        request = Object.freeze({
          ...request,
          inputs: Object.freeze({
            ...request.inputs,
            formedMoments: publication,
          }),
        });
        program = cloudSpatialProxyConsumerProgram(request, options);
        if (!program) {
          this.deactivate();
          return null;
        }
      }
      if (!program) {
        return null;
      }
      this.last = { capture, request, gpu: owned.gpu };
      this.producer.prepare(request, owned.gpu, capture.frame, capture.context);
      let reader = this.readers.get(capture.viewKey);
      if (!reader) {
        reader = new CloudSpatialProxyView(
          this.device,
          this.producer,
          this.retire,
        );
        this.readers.set(capture.viewKey, reader);
      }
      if (!reader.prepare(request, owned.gpu, options)) {
        return null;
      }
      const selected = reader;
      const serial = this.serial;
      const current = (): boolean =>
        !this.disposed &&
        this.serial === serial &&
        this.readers.get(capture.viewKey) === selected &&
        request.inputs.current() &&
        (!request.inputs.formedMoments ||
          request.inputs.formedMoments.current()) &&
        owned.gpu.current() &&
        selected.ready;
      const bindings = new WeakMap<
        GPUCommandEncoder,
        CloudSpatialProxyViewBinding
      >();
      return Object.freeze({
        request,
        gpu: owned.gpu,
        program,
        current,
        binding(
          owner: CloudSpatialProxyEncoderOwner,
          encoder: GPUCommandEncoder,
        ) {
          if (!capture.encoderCurrent(encoder) || !current()) {
            return null;
          }
          const prior = bindings.get(encoder);
          if (prior) {
            return prior;
          }
          const result = selected.binding(
            owner,
            encoder,
            request,
            owned.gpu,
            options,
          );
          if (!result || !current()) {
            return null;
          }
          bindings.set(encoder, result);
          return result;
        },
      });
    } catch (error) {
      this.deactivate();
      throw error;
    } finally {
      owned.release();
      this.prune();
    }
  }
  deactivate(): void {
    ++this.mutationDepth;
    try {
      this.deactivateCurrent();
    } finally {
      --this.mutationDepth;
      this.prune();
    }
  }
  private deactivateCurrent(): void {
    const previous = this.last;
    this.last = null;
    if (!previous && this.readers.size === 0) {
      // No frame was ever selected, but a refused preparation may still hold
      // acquired inputs; release them with the formed owner.
      let failure: unknown;
      for (const cleanup of [
        () => this.inputs.deactivate(),
        () => this.moments.deactivateFormed(),
      ]) {
        try {
          cleanup();
        } catch (error) {
          failure ??= error;
        }
      }
      this.prune();
      if (failure !== undefined) {
        throw failure;
      }
      return;
    }
    ++this.serial;
    const readers = [...this.readers.values()];
    this.readers.clear();
    let failure: unknown;
    for (const reader of readers) {
      this.retiredReaders.add(reader);
    }
    for (const cleanup of [
      ...readers.map((reader) => () => reader.destroy()),
      () => {
        if (previous) {
          this.producer.prepare(
            {
              ...previous.request,
              options: {
                ...previous.request.options,
                cloudSpatialHlod: false,
                cloudSpatialImpostor: false,
              },
            },
            previous.gpu,
            previous.capture.frame,
            previous.capture.context,
          );
        }
      },
      () => this.inputs.deactivate(),
      () => this.moments.deactivateFormed(),
    ]) {
      try {
        cleanup();
      } catch (error) {
        failure ??= error;
      }
    }
    this.prune();
    if (failure !== undefined) {
      throw failure;
    }
  }
  releaseView(viewKey: object): void {
    ++this.mutationDepth;
    try {
      this.releaseViewCurrent(viewKey);
    } finally {
      --this.mutationDepth;
      this.prune();
    }
  }
  private releaseViewCurrent(viewKey: object): void {
    const reader = this.readers.get(viewKey);
    this.readers.delete(viewKey);
    if (reader) {
      this.retiredReaders.add(reader);
      try {
        reader.destroy();
      } finally {
        this.prune();
      }
    }
  }
  /** Retries failed native retirement only when explicitly requested by the owner. */
  retryRetirement(): void {
    ++this.mutationDepth;
    try {
      this.retryRetirementCurrent();
    } finally {
      --this.mutationDepth;
      this.prune();
    }
  }
  private retryRetirementCurrent(): void {
    let failure: unknown;
    for (const cleanup of [
      () => this.inputs.retryRetirement(),
      () => this.producer.retry(),
      () => this.moments.retryRetirement(),
      ...[...this.readers.values(), ...this.retiredReaders].map(
        (reader) => () => reader.retryRetirement(),
      ),
    ]) {
      try {
        cleanup();
      } catch (error) {
        failure ??= error;
      }
    }
    this.prune();
    if (failure !== undefined) {
      throw failure;
    }
  }
  destroy(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    ++this.serial;
    retiringRoots.add(this);
    this.last = null;
    const readers = [...this.readers.values()];
    this.readers.clear();
    for (const reader of readers) {
      this.retiredReaders.add(reader);
    }
    let failure: unknown;
    for (const cleanup of [
      ...readers.map((reader) => () => reader.destroy()),
      () => this.producer.destroy(),
      () => this.moments.destroy(),
      () => this.inputs.destroy(),
    ]) {
      try {
        cleanup();
      } catch (error) {
        failure ??= error;
      }
    }
    this.prune();
    if (failure !== undefined) {
      throw failure;
    }
  }
}
