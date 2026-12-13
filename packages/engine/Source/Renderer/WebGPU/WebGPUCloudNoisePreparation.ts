/// <reference types="@webgpu/types" />
import {
  buildCloudNoiseResources,
  type CloudNoiseResources,
} from "./WebGPUCloudNoiseResources.js";
import {
  prepareCloudNoisePipelines,
  type CloudNoisePipelines,
} from "./WebGPUCloudNoisePipelines.js";

interface NoiseRequest {
  perlinWorley: boolean;
  pipelines: CloudNoisePipelines | null;
  failed: boolean;
  error: unknown;
}

interface NoiseEpoch {
  resources: CloudNoiseResources;
  leases: number;
  retired: boolean;
  flushing: boolean;
  failed: boolean;
  pending: Set<GPUTexture>;
  inFlight: Set<GPUTexture>;
}

export interface CloudNoiseLease {
  readonly device: GPUDevice;
  readonly shape: GPUTexture;
  readonly detail: GPUTexture;
  readonly shapeView: GPUTextureView;
  readonly detailView: GPUTextureView;
  readonly sampler: GPUSampler;
  current(): boolean;
  release(): void;
}

export class CloudNoisePreparation {
  private readonly device: GPUDevice;
  private readonly retireTexture: (texture: GPUTexture) => void;
  private request: NoiseRequest | null = null;
  private resources: CloudNoiseResources | null = null;
  private readonly epochs = new Map<CloudNoiseResources, NoiseEpoch>();
  private destroyed = false;
  private retiring = false;

  constructor(
    device: GPUDevice,
    retireTexture: (texture: GPUTexture) => void = (texture) =>
      texture.destroy(),
  ) {
    this.device = device;
    this.retireTexture = retireTexture;
  }

  get waitingForPipelines(): boolean {
    return (
      !this.destroyed &&
      this.request !== null &&
      this.request.pipelines === null &&
      !this.request.failed
    );
  }

  prepare(perlinWorley: boolean): CloudNoiseResources | null {
    if (this.destroyed) {
      return null;
    }
    if (this.resources && (!perlinWorley || this.resources.shapePWSampleView)) {
      return this.resources;
    }
    if (!this.request || this.request.perlinWorley !== perlinWorley) {
      const request: NoiseRequest = {
        perlinWorley,
        pipelines: null,
        failed: false,
        error: undefined,
      };
      this.request = request;
      void prepareCloudNoisePipelines(this.device, perlinWorley).then(
        (pipelines) => {
          if (!this.destroyed && this.request === request) {
            request.pipelines = pipelines;
          }
        },
        (error: unknown) => {
          if (!this.destroyed && this.request === request) {
            request.failed = true;
            request.error = error;
          }
        },
      );
    }
    const request = this.request;
    if (request.failed) {
      throw request.error;
    }
    if (!request.pipelines) {
      return null;
    }

    // Allocation and submission stay in the caller's frame preparation lease.
    // A completion only publishes pipeline readiness, never GPU resources.
    const resources = buildCloudNoiseResources(
      this.device,
      128,
      32,
      perlinWorley,
      request.pipelines,
    );
    if (!resources) {
      return null;
    }
    this.epochs.set(resources, {
      resources,
      leases: 0,
      retired: false,
      flushing: false,
      failed: false,
      pending: new Set(
        [
          resources.shapeTexture,
          resources.shapePWTexture,
          resources.detailTexture,
        ].filter((texture): texture is GPUTexture => texture !== null),
      ),
      inFlight: new Set(),
    });
    // Native boundaries can invalidate the owner before a completed bake is published.
    if (this.destroyed || this.request !== request) {
      this.retire(resources);
      return null;
    }
    const previous = this.resources;
    this.resources = resources;
    let failed = false;
    let failure: unknown;
    try {
      this.retire(previous);
    } catch (error) {
      failed = true;
      failure = error;
    }
    const current =
      !this.destroyed &&
      this.resources === resources &&
      this.request === request;
    if (!current) {
      try {
        this.retire(resources);
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
        }
      }
    }
    if (failed) {
      throw failure;
    }
    return current ? resources : null;
  }

  retain(
    resources: CloudNoiseResources,
    perlinWorley: boolean,
  ): CloudNoiseLease | null {
    const epoch = this.epochs.get(resources);
    const shape = perlinWorley
      ? resources.shapePWTexture
      : resources.shapeTexture;
    const shapeView = perlinWorley
      ? resources.shapePWSampleView
      : resources.shapeSampleView;
    if (
      this.destroyed ||
      this.resources !== resources ||
      !epoch ||
      epoch.retired ||
      !shape ||
      !shapeView ||
      epoch.leases >= Number.MAX_SAFE_INTEGER
    ) {
      return null;
    }
    const detail = resources.detailTexture;
    const detailView = resources.detailSampleView;
    const sampler = resources.sampler3d;
    epoch.leases++;
    let released = false;
    return Object.freeze({
      device: this.device,
      shape,
      detail,
      shapeView,
      detailView,
      sampler,
      current: () =>
        !released &&
        !this.destroyed &&
        !epoch.retired &&
        this.resources === resources &&
        shape ===
          (perlinWorley ? resources.shapePWTexture : resources.shapeTexture) &&
        shapeView ===
          (perlinWorley
            ? resources.shapePWSampleView
            : resources.shapeSampleView) &&
        detail === resources.detailTexture &&
        detailView === resources.detailSampleView &&
        sampler === resources.sampler3d,
      release: () => {
        if (released) {
          return;
        }
        released = true;
        epoch.leases--;
        this.flushEpoch(epoch);
      },
    });
  }

  destroy(): void {
    if (this.destroyed) {
      this.retryRetirement();
      return;
    }
    this.destroyed = true;
    this.request = null;
    const resources = this.resources;
    this.resources = null;
    this.retire(resources);
  }

  private retire(resources: CloudNoiseResources | null): void {
    if (!resources) {
      return;
    }
    const epoch = this.epochs.get(resources);
    if (!epoch) {
      return;
    }
    epoch.retired = true;
    this.flushEpoch(epoch);
  }

  private flushEpoch(epoch: NoiseEpoch): void {
    if (
      epoch.flushing ||
      epoch.failed ||
      !epoch.retired ||
      epoch.leases !== 0
    ) {
      return;
    }
    const retiring = this.retiring;
    this.retiring = true;
    epoch.flushing = true;
    const errors: unknown[] = [];
    try {
      for (const texture of [...epoch.pending]) {
        // A retirement callback may reenter destroy or retry while this texture is in flight.
        epoch.pending.delete(texture);
        epoch.inFlight.add(texture);
        try {
          this.retireTexture(texture);
        } catch (error) {
          epoch.pending.add(texture);
          epoch.failed = true;
          errors.push(error);
        } finally {
          epoch.inFlight.delete(texture);
        }
      }
      if (epoch.pending.size === 0 && epoch.inFlight.size === 0) {
        this.epochs.delete(epoch.resources);
      }
    } finally {
      epoch.flushing = false;
      this.retiring = retiring;
    }
    if (errors.length) {
      throw errors[0];
    }
  }

  retryRetirement(): void {
    if (this.retiring) {
      return;
    }
    this.retiring = true;
    const errors: unknown[] = [];
    const epochs = [...this.epochs.values()];
    const retryable = new Set(epochs.filter((epoch) => epoch.failed));
    try {
      for (const epoch of epochs) {
        // Failures created by a nested final release belong to a later retry.
        if (retryable.has(epoch)) {
          epoch.failed = false;
        }
        try {
          this.flushEpoch(epoch);
        } catch (error) {
          errors.push(error);
        }
      }
    } finally {
      this.retiring = false;
    }
    if (errors.length) {
      throw errors[0];
    }
  }
}

interface CloudNoiseCache {
  noise: CloudNoiseResources | null;
  noiseBaked: boolean;
  noisePreparation: CloudNoisePreparation | null;
}

export interface CloudNoiseBindings {
  shapeView: GPUTextureView;
  detailView: GPUTextureView;
  sampler: GPUSampler;
}

export function ensureCloudNoiseBaked(
  device: GPUDevice,
  cache: CloudNoiseCache,
  perlinWorley: boolean,
  retireTexture: (texture: GPUTexture) => void,
): CloudNoiseBindings | null {
  // A prepared set remains valid across quality changes that do not need a
  // different shape texture. In particular, value noise reuses a PW bake.
  let resources = cache.noise;
  if (
    !cache.noiseBaked ||
    !resources ||
    (perlinWorley && !resources.shapePWSampleView)
  ) {
    cache.noisePreparation ??= new CloudNoisePreparation(device, retireTexture);
    resources = cache.noisePreparation.prepare(perlinWorley);
    if (!resources) {
      return null;
    }
    cache.noise = resources;
    cache.noiseBaked = true;
  }
  return {
    shapeView: perlinWorley
      ? resources.shapePWSampleView!
      : resources.shapeSampleView,
    detailView: resources.detailSampleView,
    sampler: resources.sampler3d,
  };
}
