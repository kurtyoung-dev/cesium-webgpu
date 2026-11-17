import { CloudInputMemory } from "./WebGPUCloudInputMemory.js";
import {
  configureCloudWorkBudgets,
  type CloudResourceRetire,
} from "./WebGPUCloudWorkBudgets.js";
import {
  registerCloudMemoryOwner,
  type CloudGpuResourceVisitor,
} from "./WebGPUCloudMemoryUsage.js";
import { writeCloudBuffer } from "./WebGPUCloudCommands.js";
import {
  cloudSpatialProxyConsumerPolicy,
  validCloudSpatialProxyFormedDomain,
  writeCloudSpatialProxyQuery,
  type CloudSpatialProxyConsumerPolicy,
  type CloudSpatialProxyReaderOptions,
} from "./WebGPUCloudSpatialProxyQuery.js";
import type {
  CloudSpatialProxy,
  CloudSpatialProxyGpuInputs,
  CloudSpatialProxyPublication,
} from "./WebGPUCloudSpatialProxy.js";
import type {
  CloudSpatialProxyRequest,
  CloudSpatialProxyEncoderOwner,
  CloudSpatialProxySourceSnapshot,
} from "./WebGPUCloudSpatialProxyTypes.js";

interface QueryEpoch {
  id: number;
  buffer: GPUBuffer;
  data: Float32Array;
  source: CloudSpatialProxySourceSnapshot;
  view: GPUTextureView;
  leases: number;
  retired: boolean;
  retiring: boolean;
}
interface Selection {
  publication: CloudSpatialProxyPublication;
  epoch: QueryEpoch;
  request: CloudSpatialProxyRequest;
  gpu: CloudSpatialProxyGpuInputs;
}
export interface CloudSpatialProxyViewBinding {
  readonly view: GPUTextureView;
  readonly uniform: GPUBuffer;
  readonly index: number;
  readonly queryEpoch: number;
  readonly definesHi: number;
  readonly definesExt: number;
}

const retiringOwners = new Set<CloudSpatialProxyView>();
const queryBytes = 48;
const maximumQueryBytes = 4 * queryBytes;

export class CloudSpatialProxyView {
  error: unknown;
  private readonly memory: CloudInputMemory;
  private readonly epochs = new Set<QueryEpoch>();
  private selection: Selection | null = null;
  private nextEpoch = 0;
  private disposed = false;
  private budgetOwner = false;

  constructor(
    readonly device: GPUDevice,
    private readonly producer: CloudSpatialProxy,
    retire: CloudResourceRetire,
  ) {
    this.memory = new CloudInputMemory((resource, destroyed, failed) => {
      retiringOwners.add(this);
      const epoch = [...this.epochs].find((value) => value.buffer === resource);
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
              this.finishRetirement();
            }
          },
          () => {
            if (settled) {
              return;
            }
            settled = true;
            if (epoch) {
              epoch.retiring = false;
            }
            try {
              failed?.();
              this.error ??= new Error(
                "Cloud geographic query retirement failed.",
              );
            } finally {
              this.finishRetirement();
            }
          },
        );
      } catch (error) {
        settled = true;
        throw error;
      }
    });
    registerCloudMemoryOwner(device, this, "SpatialProxyView");
  }

  get bytes(): number {
    return this.memory.bytes;
  }
  get ready(): boolean {
    const selected = this.selection;
    return (
      !!selected &&
      this.current(selected.publication, selected.request, selected.gpu)
    );
  }

  private current(
    publication: CloudSpatialProxyPublication,
    request: CloudSpatialProxyRequest,
    gpu: CloudSpatialProxyGpuInputs,
  ): boolean {
    if (
      this.disposed ||
      request.inputs.device !== this.device ||
      this.producer.device !== this.device
    ) {
      return false;
    }
    try {
      return (
        gpu.current() === true &&
        publication.current() === true &&
        publication.source.current() === true &&
        publication.source.matches(request) === true
      );
    } catch {
      return false;
    }
  }

  private physical(
    publication: CloudSpatialProxyPublication,
    policy: CloudSpatialProxyConsumerPolicy,
  ): boolean {
    const { source, texture, levels } = publication;
    const formed = source.inputs.formedMoments;
    if ((policy.formedMoments === true) !== (formed !== undefined)) {
      return false;
    }
    if (
      formed &&
      (this.disposed ||
        !formed.current() ||
        !formed.plan.current() ||
        !validCloudSpatialProxyFormedDomain(formed.domain) ||
        !policy.domain ||
        !formed.domain.every(
          (value, index) => value === policy.domain![index],
        ) ||
        formed.plan.source.width !== source.width ||
        formed.plan.source.layers !== source.layers ||
        formed.plan.source.inputs.device !== this.device ||
        !formed.current() ||
        this.disposed)
    ) {
      return false;
    }
    const width = source.width;
    const layers =
      policy.kind === "joint"
        ? 6
        : policy.kind === "population" && !source.inputs.geographic
          ? 2
          : 3;
    // The producer publishes an explicit 2d-array view. Native views expose no
    // descriptor to inspect, so validate its underlying physical texture here.
    return (
      !!publication.view &&
      [128, 256, 512, 1024].includes(width) &&
      source.layers === layers &&
      texture.dimension === "2d" &&
      texture.format === "rgba32float" &&
      texture.sampleCount === 1 &&
      texture.width === width &&
      texture.height === width / 2 &&
      texture.depthOrArrayLayers === layers &&
      levels === Math.log2(width) + 1 &&
      texture.mipLevelCount === levels &&
      (texture.usage & GPUTextureUsage.TEXTURE_BINDING) !== 0
    );
  }

  private retireEpoch(epoch: QueryEpoch): void {
    epoch.retired = true;
    if (
      epoch.leases !== 0 ||
      epoch.retiring ||
      !this.memory.owns(epoch.buffer)
    ) {
      return;
    }
    epoch.retiring = true;
    try {
      this.memory.retire(epoch.buffer);
    } catch (error) {
      epoch.retiring = false;
      this.error = error;
    }
    this.finishRetirement();
  }

  private finishRetirement(): void {
    for (const epoch of this.epochs) {
      if (!this.memory.owns(epoch.buffer)) {
        this.epochs.delete(epoch);
      }
    }
    if ([...this.epochs].some((epoch) => epoch.retired)) {
      retiringOwners.add(this);
    } else {
      retiringOwners.delete(this);
    }
    if (this.memory.bytes === 0 && this.budgetOwner) {
      configureCloudWorkBudgets(this.device, this, false);
      this.budgetOwner = false;
    }
  }

  private clearSelection(): void {
    const selected = this.selection;
    this.selection = null;
    if (!selected) {
      return;
    }
    try {
      this.retireEpoch(selected.epoch);
    } finally {
      try {
        selected.publication.release();
      } catch (error) {
        this.error = error;
      }
    }
  }

  private createEpoch(
    publication: CloudSpatialProxyPublication,
    data: Float32Array,
  ): QueryEpoch | null {
    if (this.memory.bytes + queryBytes > maximumQueryBytes) {
      return null;
    }
    if (!this.budgetOwner) {
      configureCloudWorkBudgets(this.device, this, true);
      this.budgetOwner = true;
    }
    let epoch: QueryEpoch | undefined;
    try {
      const buffer = this.memory.allocate(this.device, queryBytes, (add) =>
        add(
          this.device.createBuffer({
            label: "Cloud geographic view query",
            size: queryBytes,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
          }),
        ),
      );
      if (!buffer) {
        this.finishRetirement();
        return null;
      }
      epoch = {
        id: ++this.nextEpoch,
        buffer,
        data: data.slice(),
        source: publication.source,
        view: publication.view,
        leases: 0,
        retired: false,
        retiring: false,
      };
      this.epochs.add(epoch);
      writeCloudBuffer(this.device, buffer, 0, epoch.data);
      return epoch;
    } catch (error) {
      this.error = error;
      if (epoch) {
        this.retireEpoch(epoch);
      }
      this.finishRetirement();
      return null;
    }
  }

  prepare(
    request: CloudSpatialProxyRequest,
    gpu: CloudSpatialProxyGpuInputs,
    options: CloudSpatialProxyReaderOptions = request.options,
  ): boolean {
    if (this.disposed) {
      return false;
    }
    let policy: CloudSpatialProxyConsumerPolicy | null;
    try {
      policy = cloudSpatialProxyConsumerPolicy(request, options);
    } catch {
      policy = null;
    }
    if (!policy || request.inputs.device !== this.device) {
      this.clearSelection();
      return false;
    }
    let publication: CloudSpatialProxyPublication | null;
    const previous = this.selection;
    if (
      previous &&
      previous.gpu === gpu &&
      this.current(previous.publication, request, gpu) &&
      this.physical(previous.publication, policy)
    ) {
      publication = previous.publication;
    } else {
      this.clearSelection();
      try {
        publication = this.producer.acquire(request, gpu);
      } catch (error) {
        this.error = error;
        return false;
      }
    }
    if (!publication) {
      return false;
    }
    if (
      !this.current(publication, request, gpu) ||
      !this.physical(publication, policy)
    ) {
      if (publication === this.selection?.publication) {
        this.clearSelection();
      } else {
        try {
          publication.release();
        } catch (error) {
          this.error = error;
        }
      }
      return false;
    }
    const data = new Float32Array(12);
    writeCloudSpatialProxyQuery(
      data,
      true,
      policy.options,
      publication.levels,
      publication.source.width,
      policy.formedMoments
        ? publication.source.inputs.formedMoments!.domain
        : undefined,
    );
    let epoch = this.selection?.epoch;
    if (
      !epoch ||
      epoch.source !== publication.source ||
      epoch.view !== publication.view ||
      !data.every((value, index) => Object.is(value, epoch!.data[index]))
    ) {
      if (this.selection) {
        const old = this.selection;
        this.selection = null;
        this.retireEpoch(old.epoch);
        if (old.publication !== publication) {
          try {
            old.publication.release();
          } catch (error) {
            this.error = error;
          }
        }
      }
      epoch = this.createEpoch(publication, data) ?? undefined;
    }
    if (!epoch || !this.current(publication, request, gpu)) {
      if (this.selection?.publication === publication) {
        this.clearSelection();
      } else {
        if (epoch) {
          this.retireEpoch(epoch);
        }
        try {
          publication.release();
        } catch (error) {
          this.error = error;
        }
      }
      return false;
    }
    this.selection = { publication, epoch, request, gpu };
    return true;
  }

  binding(
    owner: CloudSpatialProxyEncoderOwner,
    encoder: GPUCommandEncoder,
    request: CloudSpatialProxyRequest,
    gpu: CloudSpatialProxyGpuInputs,
    options: CloudSpatialProxyReaderOptions = request.options,
  ): CloudSpatialProxyViewBinding | null {
    if (!this.prepare(request, gpu, options)) {
      return null;
    }
    const selected = this.selection!;
    const { publication, epoch } = selected;
    const policy = cloudSpatialProxyConsumerPolicy(request, options);
    if (!policy || !encoder || !this.current(publication, request, gpu)) {
      return null;
    }
    epoch.leases++;
    let released = false;
    const releaseQuery = (): void => {
      if (released) {
        return;
      }
      released = true;
      epoch.leases--;
      if (epoch.retired) {
        this.retireEpoch(epoch);
      }
    };
    let admitting = true,
      early = false,
      registered = false;
    let accepted = false;
    const admission: CloudSpatialProxyEncoderOwner = {
      enqueueAfterCommandEncoderSubmit: (candidate, complete) => {
        if (registered || candidate !== encoder) {
          return false;
        }
        registered = true;
        try {
          accepted =
            owner.enqueueAfterCommandEncoderSubmit(encoder, (submitted) => {
              if (admitting) {
                early = true;
              }
              try {
                complete(submitted);
              } finally {
                releaseQuery();
              }
            }) === true;
          return accepted;
        } catch (error) {
          this.error = error;
          throw error;
        }
      },
    };
    let retained = false;
    try {
      retained = publication.retainForEncoder(admission, encoder);
    } catch (error) {
      this.error = error;
    }
    admitting = false;
    if (!retained || !registered || !accepted) {
      releaseQuery();
      return null;
    }
    if (
      early ||
      this.selection !== selected ||
      !this.current(publication, request, gpu)
    ) {
      if (this.selection === selected) {
        this.clearSelection();
      }
      return null;
    }
    return Object.freeze({
      view: publication.view,
      uniform: epoch.buffer,
      index: publication.index,
      queryEpoch: epoch.id,
      definesHi: policy.definesHi,
      definesExt: policy.definesExt,
    });
  }

  destroy(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.clearSelection();
    this.retryRetirement();
  }

  retryRetirement(): void {
    for (const epoch of this.epochs) {
      if (epoch.retired) {
        this.retireEpoch(epoch);
      }
    }
    this.finishRetirement();
  }

  visitGpuResources(visit: CloudGpuResourceVisitor): void {
    this.memory.visit(visit, this.disposed);
  }
}
