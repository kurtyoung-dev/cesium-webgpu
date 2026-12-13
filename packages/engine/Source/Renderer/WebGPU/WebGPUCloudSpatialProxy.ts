/// <reference types="@webgpu/types" />
import {
  configureCloudWorkBudgets,
  beginCloudWorkFrame,
  requestCloudRefresh,
  type CloudResourceRetire,
} from "./WebGPUCloudWorkBudgets.js";
import {
  recordCloudPass,
  type CloudFrameCounters,
} from "./WebGPUCloudObservability.js";
import {
  submitCloudCommands,
  settleCloudCommands,
  writeCloudBuffer,
} from "./WebGPUCloudCommands.js";
import { captureCloudSpatialProxyRequest } from "./WebGPUCloudSpatialProxyRequest.js";
import { cloudFormedNodeBuildWords } from "./WebGPUCloudFormedNodePlan.js";
import type { CloudFormedNodeBankLease } from "./WebGPUCloudFormedNodeBanks.js";
import { cloudSpatialProxyRows } from "./WebGPUCloudSpatialProxyMaterial.js";
import { CloudSpatialProxyResources } from "./WebGPUCloudSpatialProxyResources.js";
import {
  requestCloudSpatialProxyProgram,
  type CloudSpatialProxyProgram,
} from "./WebGPUCloudSpatialProxyProgram.js";
import { ShaderDefineHi } from "./WebGPUShaderDefines.js";
import { cloudWeatherMaterialBytes } from "./WebGPUCloudWeatherMaterial.js";
import type {
  CloudSpatialProxyRequest,
  CloudSpatialProxySourceSnapshot,
  CloudSpatialProxyEncoderOwner,
} from "./WebGPUCloudSpatialProxyTypes.js";
import type { WebGPUPassTimestampProvider } from "./WebGPUPerformanceManager.js";

type TimingContext = Partial<WebGPUPassTimestampProvider> & {
  _cloudCache?: { observability?: CloudFrameCounters } | null;
};

export interface CloudSpatialProxyGpuInputs {
  readonly flow?: GPUBuffer;
  // The owner must retain the exact weather/noise/material/flow native epoch.
  retain(): () => void;
  current(): boolean;
}
export interface CloudSpatialProxyPublication {
  readonly view: GPUTextureView;
  readonly texture: GPUTexture;
  readonly source: CloudSpatialProxySourceSnapshot;
  readonly levels: number;
  readonly index: number;
  current(): boolean;
  release(): void;
  retainForEncoder(
    owner: CloudSpatialProxyEncoderOwner,
    encoder: GPUCommandEncoder,
  ): boolean;
}
interface SourceLease {
  release: () => void;
  references: number;
}
interface Field {
  source: CloudSpatialProxySourceSnapshot;
  gpu: CloudSpatialProxyGpuInputs;
  flow?: GPUBuffer;
  formed?: CloudFormedNodeBankLease;
  resources: CloudSpatialProxyResources;
  lease: SourceLease;
  index: number;
  retired: boolean;
}
interface Batch extends Field {
  row: number;
  column: number;
  mip: number;
  program: CloudSpatialProxyProgram;
}

function retainSource(lease: SourceLease): () => void {
  if (lease.references <= 0) {
    throw new Error("Cloud geographic source lease was released.");
  }
  lease.references++;
  let released = false;
  return () => {
    if (!released) {
      released = true;
      releaseSource(lease);
    }
  };
}
function releaseSource(lease: SourceLease): void {
  if (lease.references <= 0) {
    return;
  }
  if (--lease.references === 0) {
    lease.release();
  }
}
function gpuCurrent(gpu: CloudSpatialProxyGpuInputs): boolean {
  try {
    return gpu.current() === true;
  } catch {
    return false;
  }
}

export class CloudSpatialProxy {
  pending = false;
  error: unknown;
  publications = 0;
  completedRows = 0;
  completedMips = 0;
  private generation = 0;
  private disposed = false;
  private budgetOwner = false;
  private resources: CloudSpatialProxyResources | null = null;
  private readonly retiredResources = new Set<CloudSpatialProxyResources>();
  private pruneRetiredResources(): void {
    for (const owner of this.retiredResources) {
      if (owner.bytes === 0) {
        this.retiredResources.delete(owner);
      }
    }
  }
  private retireResources(resources: CloudSpatialProxyResources | null): void {
    if (resources) {
      this.retiredResources.add(resources);
      try {
        resources.destroy();
      } finally {
        this.pruneRetiredResources();
      }
    }
  }
  private active: Field | null = null;
  private batch: Batch | null = null;
  private preparing: {
    source: CloudSpatialProxySourceSnapshot;
    gpu: CloudSpatialProxyGpuInputs;
    flow?: GPUBuffer;
    lease: SourceLease;
  } | null = null;
  private failure: CloudSpatialProxySourceSnapshot | null = null;
  private deferred = false;
  private readonly producedFrames = new WeakMap<object, number>();

  constructor(
    readonly device: GPUDevice,
    private readonly retire: CloudResourceRetire,
  ) {}
  get needsFrame(): boolean {
    return this.pending || this.batch !== null || this.deferred;
  }

  private matches(
    field: Pick<Field, "source" | "gpu" | "flow"> & {
      formed?: CloudFormedNodeBankLease;
    },
    request: CloudSpatialProxyRequest,
    gpu: CloudSpatialProxyGpuInputs,
  ): boolean {
    return (
      field.source.matches(request) &&
      field.gpu === gpu &&
      field.flow === gpu.flow &&
      (!field.formed || field.formed.current()) &&
      gpuCurrent(gpu)
    );
  }
  private retireField(field: Field | null): void {
    if (field && !field.retired) {
      field.retired = true;
      releaseSource(field.lease);
    }
  }
  private cancelPreparation(): void {
    this.generation++;
    const preparing = this.preparing,
      batch = this.batch;
    this.preparing = null;
    this.batch = null;
    this.pending = false;
    this.completedRows = 0;
    this.completedMips = 0;
    this.deferred = false;
    try {
      if (preparing) {
        releaseSource(preparing.lease);
      }
    } finally {
      this.retireField(batch);
    }
  }

  prepare(
    request: CloudSpatialProxyRequest,
    gpu: CloudSpatialProxyGpuInputs,
    frame: { scope: object; number: number },
    context?: TimingContext,
  ): boolean {
    if (this.disposed) {
      return false;
    }
    const retained =
      this.active?.source ?? this.batch?.source ?? this.preparing?.source;
    const snapshot = retained?.matches(request)
      ? retained
      : captureCloudSpatialProxyRequest(request);
    const mode = request.options as typeof request.options & {
      cloudSpatialProxyRegional?: boolean;
      cloudSpatialProxyProfiles?: boolean;
      cloudSpatialProxyResidency?: boolean;
      cloudSpatialProxyPages?: boolean;
    };
    const flow = request.inputs.publication.flow;
    const flowBytes = flow
      ? 16 + (flow.width * flow.height + 2) * (flow.altitudes?.length ?? 1) * 32
      : 48;
    const materialBytes = request.inputs.typedMaterials
      ? cloudWeatherMaterialBytes(
          request.inputs.publication,
          undefined,
          request.inputs.populations,
        )
      : 0;
    const formedRequested =
      request.options.cloudSpatialProxyFormedMoments === true;
    const formedPublication = request.inputs.formedMoments;
    const buildBytes = formedRequested ? 48 : 32;
    const unsupported =
      formedRequested !== !!formedPublication ||
      request.inputs.transition ||
      request.inputs.device !== this.device ||
      mode.cloudSpatialProxyRegional === true ||
      mode.cloudSpatialProxyProfiles === true ||
      mode.cloudSpatialProxyResidency === true ||
      mode.cloudSpatialProxyPages === true ||
      ![
        Math.fround(-Math.PI),
        Math.fround(-Math.PI / 2),
        Math.fround(2 * Math.PI),
        Math.fround(Math.PI),
      ].every((value, index) => request.data[68 + index] === value) ||
      request.data[42] <= 0 ||
      request.data[62] <= 0 ||
      request.data[41] <= request.data[40] ||
      request.data[96] <= 0 ||
      ((request.inputs.definesHi & ShaderDefineHi.CLOUD_JOINT_SPATIAL_PROXY) !==
        0) !==
        (snapshot?.layers === 6) ||
      !Number.isSafeInteger(frame.number) ||
      frame.number < 0 ||
      (request.inputs.geographic && (!gpu.flow || gpu.flow.size < flowBytes)) ||
      (request.inputs.typedMaterials &&
        (request.inputs.materialBuffer?.size ?? 0) < materialBytes) ||
      !gpuCurrent(gpu);
    if (!snapshot || unsupported) {
      this.cancelPreparation();
      this.retireField(this.active);
      this.active = null;
      return false;
    }
    if (!this.budgetOwner) {
      configureCloudWorkBudgets(this.device, this, true);
      this.budgetOwner = true;
    }
    if (this.active && !this.matches(this.active, request, gpu)) {
      this.retireField(this.active);
      this.active = null;
    }
    if (this.active) {
      return true;
    }
    if (this.failure?.matches(request)) {
      return false;
    }
    this.failure = null;
    if (this.preparing && !this.matches(this.preparing, request, gpu)) {
      this.cancelPreparation();
    }
    if (this.batch && !this.matches(this.batch, request, gpu)) {
      this.cancelPreparation();
    }
    if (!this.batch && !this.pending) {
      this.deferred = false;
      let lease: SourceLease;
      const retainingGeneration = this.generation;
      try {
        lease = { release: gpu.retain(), references: 1 };
        if (
          formedRequested &&
          (!snapshot.current() ||
            !gpuCurrent(gpu) ||
            this.disposed ||
            this.generation !== retainingGeneration)
        ) {
          releaseSource(lease);
          return false;
        }
      } catch (error) {
        this.error = error;
        this.failure = snapshot;
        return false;
      }
      const generation = ++this.generation;
      const preparing = { source: snapshot, gpu, flow: gpu.flow, lease };
      this.preparing = preparing;
      this.pending = true;
      void Promise.resolve()
        .then(() => requestCloudSpatialProxyProgram(request.inputs))
        .then((program) => {
          if (
            this.preparing !== preparing ||
            generation !== this.generation ||
            this.disposed
          ) {
            return;
          }
          let transferred = false;
          try {
            if (
              !program ||
              program.buildBytes !== buildBytes ||
              !snapshot.current() ||
              !gpuCurrent(gpu) ||
              preparing.flow !== gpu.flow
            ) {
              return;
            }
            let resources = this.resources;
            if (
              !resources ||
              resources.width !== snapshot.width ||
              resources.layers !== snapshot.layers ||
              resources.buildBytes !== buildBytes
            ) {
              this.resources = null;
              this.retireResources(resources);
              resources = new CloudSpatialProxyResources(
                this.device,
                (resource, destroyed, failed) =>
                  this.retire(
                    resource,
                    () => {
                      try {
                        destroyed();
                      } finally {
                        this.pruneRetiredResources();
                      }
                    },
                    failed,
                  ),
              );
              this.resources = resources;
              if (
                !resources.allocate(snapshot.width, snapshot.layers, buildBytes)
              ) {
                this.error = resources.error;
                this.deferred = resources.error === undefined;
                if (resources.error !== undefined) {
                  this.failure = snapshot;
                }
                this.retireResources(resources);
                if (this.resources === resources) {
                  this.resources = null;
                }
                return;
              }
            }
            if (
              this.preparing !== preparing ||
              generation !== this.generation ||
              this.disposed ||
              this.resources !== resources ||
              !snapshot.current() ||
              !gpuCurrent(gpu)
            ) {
              this.retireResources(resources);
              if (this.resources === resources) {
                this.resources = null;
              }
              return;
            }
            let index = [0, 1].find((value) => resources.writable(value));
            if (index === undefined) {
              this.deferred = true;
              return;
            }
            let formed: CloudFormedNodeBankLease | null = null;
            let formedTransferred = false;
            try {
              if (formedPublication) {
                for (const candidate of [0, 1] as const) {
                  if (!resources.writable(candidate)) {
                    continue;
                  }
                  formed = formedPublication.acquire(candidate);
                  if (formed) {
                    index = candidate;
                    break;
                  }
                  if (
                    this.preparing !== preparing ||
                    generation !== this.generation ||
                    this.disposed ||
                    lease.references <= 0
                  ) {
                    return;
                  }
                }
              }
              if (formedPublication && !formed) {
                this.deferred = true;
                return;
              }
              // Acquisition can reenter cancellation or destruction. Keep this hold
              // local until the original source lease is still owned and current.
              if (
                (formed && !formed.current()) ||
                !snapshot.current() ||
                !gpuCurrent(gpu) ||
                this.preparing !== preparing ||
                generation !== this.generation ||
                this.disposed ||
                this.resources !== resources ||
                !resources.writable(index) ||
                lease.references <= 0
              ) {
                return;
              }
              if (formed) {
                const releaseInputs = lease.release;
                const retained = formed;
                lease.release = () => {
                  try {
                    releaseInputs();
                  } finally {
                    retained.release();
                  }
                };
              }
              this.batch = {
                source: snapshot,
                gpu,
                flow: preparing.flow,
                formed: formed ?? undefined,
                lease,
                resources,
                index,
                retired: false,
                row: 0,
                column: 0,
                mip: 1,
                program,
              };
              formedTransferred = true;
              transferred = true;
            } finally {
              if (!formedTransferred) {
                formed?.release();
              }
            }
          } catch (error) {
            this.error = error;
            this.failure = snapshot;
          } finally {
            if (this.preparing === preparing) {
              this.pending = false;
              this.preparing = null;
              if (!transferred) {
                releaseSource(lease);
              }
            }
          }
        })
        .catch((error) => {
          if (generation !== this.generation || this.disposed) {
            return;
          }
          if (this.preparing === preparing) {
            this.preparing = null;
            this.pending = false;
            try {
              releaseSource(lease);
            } finally {
              this.error = error;
              this.failure = snapshot;
            }
          } else {
            this.error = error;
            this.failure = snapshot;
          }
        });
      return false;
    }
    const batch = this.batch;
    if (!batch) {
      return false;
    }
    beginCloudWorkFrame(this.device, frame.scope, frame.number);
    if (
      this.producedFrames.get(frame.scope) === frame.number ||
      !requestCloudRefresh(this.device, this)
    ) {
      return false;
    }
    this.producedFrames.set(frame.scope, frame.number);
    const release = batch.resources.retain(batch.index),
      releaseInputs = retainSource(batch.lease);
    if (!release) {
      releaseInputs();
      return false;
    }
    let encoder: GPUCommandEncoder | undefined;
    let settleOwnSubmit: ((submitted: boolean) => void) | undefined;
    const submitDevice = this.device,
      submitQueue = submitDevice.queue;
    try {
      const field = batch.resources.field(batch.index);
      if (
        !field ||
        !batch.source.current() ||
        !gpuCurrent(gpu) ||
        (batch.formed && !batch.formed.current())
      ) {
        this.cancelPreparation();
        return false;
      }
      encoder = this.device.createCommandEncoder({
        label: "Cloud geographic proxy refresh",
      });
      if (batch.formed) {
        let open = true,
          settled = false;
        let complete: ((submitted: boolean) => void) | undefined;
        const ownEncoder = encoder;
        const owner: CloudSpatialProxyEncoderOwner = {
          enqueueAfterCommandEncoderSubmit: (candidate, callback) => {
            if (
              !open ||
              settled ||
              complete ||
              candidate !== ownEncoder ||
              this.disposed ||
              this.batch !== batch ||
              this.device !== submitDevice ||
              submitDevice.queue !== submitQueue
            ) {
              return false;
            }
            complete = callback;
            return true;
          },
        };
        settleOwnSubmit = (submitted) => {
          if (settled) {
            return;
          }
          settled = true;
          open = false;
          const callback = complete;
          complete = undefined;
          callback?.(submitted);
        };
        let admitted = false;
        try {
          admitted = batch.formed.retainForEncoder(owner, ownEncoder);
        } finally {
          open = false;
        }
        if (!admitted || !complete) {
          throw new Error("Cloud formed-node encoder admission failed.");
        }
      }
      const columns = batch.row < batch.source.width / 2;
      const descriptor = {
        label: columns
          ? "Cloud spatial proxy columns"
          : "Cloud spatial proxy hierarchy",
      };
      const pass = encoder.beginComputePass(
        context?.withComputePassTimestamps?.(descriptor) ?? descriptor,
      );
      recordCloudPass(context?._cloudCache?.observability, descriptor.label);
      let rows = 0,
        columnCount = 0;
      if (columns) {
        rows = batch.formed
          ? 1
          : Math.min(
              batch.source.width / 2 - batch.row,
              cloudSpatialProxyRows(request.options, batch.source.width / 2),
            );
        writeCloudBuffer(
          this.device,
          field.material,
          0,
          batch.source.material,
          context,
        );
        const build = batch.formed
          ? cloudFormedNodeBuildWords(
              batch.source.inputs.formedMoments!.plan,
              batch.row,
              batch.column,
            )
          : new Uint32Array([
              batch.row,
              rows,
              batch.source.width,
              batch.source.width / 2,
              4,
              batch.source.heightSamples,
              0,
              0,
            ]);
        if (!build) {
          throw new Error("Cloud formed-node tile became stale.");
        }
        columnCount = batch.formed ? build[9] : batch.source.width;
        writeCloudBuffer(this.device, field.build, 0, build, context);
        const inputs = batch.source.inputs;
        const bindings = new Map<number, GPUBindingResource>([
          [3, { buffer: field.material }],
          [4, inputs.weather],
          [5, inputs.weatherSampler],
          [6, inputs.shape],
          [7, inputs.detail],
          [8, inputs.noiseSampler],
        ]);
        if (inputs.materialBuffer) {
          bindings.set(31, { buffer: inputs.materialBuffer });
        }
        if (batch.flow) {
          bindings.set(15, { buffer: batch.flow });
        }
        const source = this.device.createBindGroup({
          layout: batch.program.sourceLayout,
          entries: batch.program.bindings
            .filter((value) => value.group === 0)
            .map((value) => {
              const resource = bindings.get(value.binding);
              if (!resource) {
                throw new Error("Cloud geographic source binding is missing.");
              }
              return { binding: value.binding, resource };
            }),
        });
        const output = this.device.createBindGroup({
          layout: batch.program.outputLayout,
          entries: [
            {
              binding: 0,
              resource: field.texture.createView({
                dimension: "2d-array",
                baseMipLevel: 0,
                mipLevelCount: 1,
              }),
            },
            { binding: 1, resource: { buffer: field.build } },
            ...(batch.formed
              ? [{ binding: 2, resource: { buffer: batch.formed.weights } }]
              : []),
          ],
        });
        pass.setPipeline(batch.program.columns);
        pass.setBindGroup(0, source);
        pass.setBindGroup(1, output);
        pass.dispatchWorkgroups(
          Math.ceil(columnCount / 8),
          Math.ceil(rows / 4),
          1,
        );
      } else {
        const mip = this.device.createBindGroup({
          layout: batch.program.mipLayout,
          entries: [
            {
              binding: 0,
              resource: field.texture.createView({
                dimension: "2d-array",
                baseMipLevel: batch.mip - 1,
                mipLevelCount: 1,
              }),
            },
            {
              binding: 1,
              resource: field.texture.createView({
                dimension: "2d-array",
                baseMipLevel: batch.mip,
                mipLevelCount: 1,
              }),
            },
            ...(batch.formed
              ? [{ binding: 2, resource: { buffer: batch.formed.domain } }]
              : []),
          ],
        });
        pass.setPipeline(batch.program.mips);
        pass.setBindGroup(0, mip);
        pass.dispatchWorkgroups(
          Math.ceil(Math.max(1, batch.source.width >> batch.mip) / 8),
          Math.ceil(Math.max(1, (batch.source.width / 2) >> batch.mip) / 4),
          batch.source.layers,
        );
      }
      pass.end();
      if (
        !batch.source.current() ||
        !gpuCurrent(gpu) ||
        (batch.formed && !batch.formed.current()) ||
        this.disposed ||
        this.batch !== batch ||
        (batch.formed &&
          (this.device !== submitDevice || submitDevice.queue !== submitQueue))
      ) {
        settleCloudCommands(context, encoder, false);
        this.cancelPreparation();
        return false;
      }
      submitCloudCommands(this.device, encoder, context);
      if (
        !batch.source.current() ||
        !gpuCurrent(gpu) ||
        (batch.formed && !batch.formed.current()) ||
        this.disposed ||
        this.batch !== batch ||
        (batch.formed &&
          (this.device !== submitDevice || submitDevice.queue !== submitQueue))
      ) {
        settleOwnSubmit?.(false);
        this.cancelPreparation();
        return false;
      }
      settleOwnSubmit?.(true);
      if (
        batch.formed &&
        (this.disposed ||
          this.batch !== batch ||
          !batch.source.current() ||
          !gpuCurrent(gpu))
      ) {
        this.cancelPreparation();
        return false;
      }
      if (columns) {
        if (batch.formed) {
          batch.column += columnCount;
          if (batch.column === batch.source.width) {
            batch.column = 0;
            batch.row++;
          }
        } else {
          batch.row += rows;
        }
        this.completedRows = batch.row;
      } else {
        batch.mip++;
        this.completedMips = batch.mip - 1;
      }
      if (
        batch.row === batch.source.width / 2 &&
        batch.mip === batch.resources.levels
      ) {
        this.active = batch;
        this.batch = null;
        this.publications++;
      }
      return this.active !== null;
    } catch (error) {
      if (encoder) {
        settleCloudCommands(context, encoder, false);
      }
      this.error = error;
      this.failure = batch.source;
      this.cancelPreparation();
      return false;
    } finally {
      try {
        settleOwnSubmit?.(false);
      } finally {
        try {
          release();
        } finally {
          releaseInputs();
        }
      }
    }
  }

  acquire(
    request: CloudSpatialProxyRequest,
    gpu: CloudSpatialProxyGpuInputs,
  ): CloudSpatialProxyPublication | null {
    const field = this.active;
    if (!field || field.retired || !this.matches(field, request, gpu)) {
      return null;
    }
    const native = field.resources.field(field.index);
    if (!native) {
      return null;
    }
    const bankRelease = field.resources.retain(field.index);
    if (!bankRelease) {
      return null;
    }
    const inputRelease = retainSource(field.lease);
    let released = false;
    const release = (): void => {
      if (!released) {
        released = true;
        try {
          bankRelease();
        } finally {
          inputRelease();
        }
      }
    };
    return Object.freeze({
      view: native.view,
      texture: native.texture,
      source: field.source,
      levels: field.resources.levels,
      index: field.index,
      current: () =>
        !released &&
        !field.retired &&
        (!field.formed || field.formed.current()) &&
        field.source.current() &&
        field.flow === gpu.flow &&
        gpuCurrent(gpu),
      release,
      retainForEncoder: (
        owner: CloudSpatialProxyEncoderOwner,
        encoder: GPUCommandEncoder,
      ): boolean => {
        if (
          released ||
          field.retired ||
          (field.formed && !field.formed.current()) ||
          !field.source.current() ||
          field.flow !== gpu.flow ||
          !gpuCurrent(gpu)
        ) {
          return false;
        }
        const bank = field.resources.retain(field.index);
        if (!bank) {
          return false;
        }
        const inputs = retainSource(field.lease);
        let done = false;
        const finish = (): void => {
          if (!done) {
            done = true;
            try {
              bank();
            } finally {
              inputs();
            }
          }
        };
        try {
          if (owner.enqueueAfterCommandEncoderSubmit(encoder, finish)) {
            return true;
          }
        } catch {
          finish();
          return false;
        }
        finish();
        return false;
      },
    });
  }
  retry(): void {
    for (const owner of this.retiredResources) {
      owner.retryRetirement();
    }
    this.pruneRetiredResources();
    this.resources?.retryRetirement();
    this.failure = null;
    this.error = undefined;
  }
  destroy(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    const active = this.active,
      resources = this.resources;
    this.active = null;
    this.resources = null;
    let error: unknown;
    for (const cleanup of [
      () => this.cancelPreparation(),
      () => this.retireField(active),
      () => this.retireResources(resources),
      () => {
        if (this.budgetOwner) {
          configureCloudWorkBudgets(this.device, this, false);
          this.budgetOwner = false;
        }
      },
    ]) {
      try {
        cleanup();
      } catch (failure) {
        error ??= failure;
      }
    }
    if (error !== undefined) {
      throw error;
    }
  }
}
