import { cloudSpatialProxyUnsupportedRequest } from "./WebGPUCloudSpatialProxyRootOptions.js";
import { ShaderDefineHi, ShaderDefineExt } from "./WebGPUShaderDefines.js";
import { CLOUD_UNIFORM_LAYOUT_FLOATS } from "./WebGPUCloudUniformLayout.js";
import {
  CLOUD_QF_NOISE_BAKED,
  CLOUD_QF_HIGH_PRECISION,
  CLOUD_QF_PLANET_DENSITY,
  CLOUD_QF_MULTI_DECK,
} from "./WebGPUCloudTierPresets.js";
const mainUniformBytes =
  CLOUD_UNIFORM_LAYOUT_FLOATS * Float32Array.BYTES_PER_ELEMENT;
import type { CloudNoisePreparation } from "./WebGPUCloudNoisePreparation.js";
import type { CloudNoiseResources } from "./WebGPUCloudNoiseResources.js";
import type { PackedWeatherSnapshot } from "../../Scene/Weather/WeatherProvider.js";
import type { CloudResourceRetire } from "./WebGPUCloudWorkBudgets.js";
import type { CloudSpatialProxyReaderOptions } from "./WebGPUCloudSpatialProxyQuery.js";
import type {
  RootSpatialCandidate,
  RootSpatialCapture,
  CloudSpatialProxyRootAdapter,
} from "./WebGPUCloudSpatialProxyRootAdapter.js";
import type { CloudSpatialProxyRootEpoch } from "./WebGPUCloudSpatialProxyRootEpoch.js";
import type {
  CloudSpatialProxyPipelines,
  CloudSpatialProxyPipelineState,
} from "./WebGPUCloudSpatialProxyPipelines.js";

type Modules = {
  adapter: typeof import("./WebGPUCloudSpatialProxyRootAdapter.js");
  epoch: typeof import("./WebGPUCloudSpatialProxyRootEpoch.js");
  options: typeof import("./WebGPUCloudSpatialProxyRootOptions.js");
  pipelines: typeof import("./WebGPUCloudSpatialProxyPipelines.js");
};
export type CloudSpatialProxyBridgeContext = RootSpatialCapture["context"] & {
  readonly _device?: GPUDevice | null;
  readonly webgpuPipelineCache?:
    import("./WebGPURenderPipelineCache.js").WebGPURenderPipelineCache | null;
};
export interface CloudSpatialProxyBridgeBindings {
  readonly depth: GPUTextureView;
  readonly mainSampler: GPUSampler;
  readonly uniform: {
    readonly buffer: GPUBuffer;
    readonly offset: 0;
    readonly byteLength: number;
    readonly device: GPUDevice;
    readonly resourceGeneration: number;
  };
  readonly skyView: GPUTextureView;
  readonly multipleScatter: GPUTextureView;
  readonly transmittance: GPUTextureView;
  readonly lutSampler: GPUSampler;
}
export interface CloudSpatialProxyBridgeFrame {
  readonly device: GPUDevice;
  readonly resourceGeneration: number;
  readonly frameNumber: number;
  readonly scope: object;
  readonly viewKey: object;
  readonly config: Readonly<CloudSpatialProxyReaderOptions>;
  readonly source: string;
  readonly selectedPipeline: GPURenderPipeline | null;
  readonly selectedDefinesHi: number;
  readonly selectedDefinesExt: number;
  readonly requestedDefinesHi: number;
  readonly requestedDefinesExt: number;
  readonly preview: boolean;
  readonly detailedLayoutEntries: readonly GPUBindGroupLayoutEntry[];
  readonly data: Float32Array;
  readonly wind: readonly [number, number, number];
  readonly publication: PackedWeatherSnapshot | null;
  readonly weatherView: GPUTextureView;
  readonly weatherSampler: GPUSampler;
  readonly noiseOwner: CloudNoisePreparation | null;
  readonly noise: CloudNoiseResources | null;
  readonly perlinWorley: boolean;
  readonly shapeView: GPUTextureView;
  readonly detailView: GPUTextureView;
  readonly noiseSampler: GPUSampler;
  readonly typedRequested: boolean;
  readonly materialActive: boolean;
  readonly materialCoherent: boolean;
  readonly materialBuffer?: GPUBuffer;
  readonly bindings: CloudSpatialProxyBridgeBindings;
  readonly state: CloudSpatialProxyPipelineState;
  sourceCurrent(): boolean;
  encoderCurrent(encoder: GPUCommandEncoder): boolean;
}
export interface CloudSpatialProxyBridgeDraw {
  readonly mainPipeline: GPURenderPipeline;
  readonly maskPipeline: GPURenderPipeline;
  readonly bindGroup: GPUBindGroup;
  readonly entries: readonly GPUBindGroupEntry[];
  readonly view: GPUTextureView;
  readonly query: GPUBuffer;
}
export interface CloudSpatialProxyBridgeFamily {
  readonly mainPipeline: GPURenderPipeline;
  readonly maskPipeline: GPURenderPipeline;
  readonly definesHi: number;
  readonly definesExt: number;
  current(): boolean;
  // A null after either pass has drawn abandons this prepared family.
  forEncoder(
    encoder: GPUCommandEncoder,
    colorView: GPUTextureView,
  ): CloudSpatialProxyBridgeDraw | null;
}
interface Unit {
  readonly device: GPUDevice;
  readonly generation: number;
  retirementComplete: boolean;
  witness: {
    epoch: () => boolean;
    external: () => boolean;
    current: () => boolean;
  } | null;
  readonly epoch: CloudSpatialProxyRootEpoch;
  readonly adapter: CloudSpatialProxyRootAdapter;
  readonly pipelines: CloudSpatialProxyPipelines;
}
async function loadModules(): Promise<Modules> {
  const [adapter, epoch, options, pipelines] = await Promise.all([
    import("./WebGPUCloudSpatialProxyRootAdapter.js"),
    import("./WebGPUCloudSpatialProxyRootEpoch.js"),
    import("./WebGPUCloudSpatialProxyRootOptions.js"),
    import("./WebGPUCloudSpatialProxyPipelines.js"),
  ]);
  return { adapter, epoch, options, pipelines };
}
const retiringBridges = new Set<CloudSpatialProxyRootBridge>();
function layoutBudget(
  entries: readonly GPUBindGroupLayoutEntry[],
  device: GPUDevice,
): { textures: number; storage: number } | null {
  const seen = new Set<number>();
  let textures = 0,
    storage = 0,
    uniforms = 0,
    samplers = 0;
  for (const entry of entries) {
    if (seen.has(entry.binding)) {
      return null;
    }
    seen.add(entry.binding);
    if ((entry.visibility & GPUShaderStage.FRAGMENT) === 0) {
      continue;
    }
    textures += Number(!!entry.texture);
    storage += Number(
      entry.buffer?.type === "storage" ||
        entry.buffer?.type === "read-only-storage",
    );
    uniforms += Number(
      !!entry.buffer && (!entry.buffer.type || entry.buffer.type === "uniform"),
    );
    samplers += Number(!!entry.sampler);
  }
  const limits = device.limits;
  return textures + 1 <=
    Math.min(16, limits.maxSampledTexturesPerShaderStage) &&
    storage <= Math.min(8, limits.maxStorageBuffersPerShaderStage) &&
    uniforms + 1 <= limits.maxUniformBuffersPerShaderStage &&
    samplers <= limits.maxSamplersPerShaderStage
    ? { textures, storage }
    : null;
}
function completeNoise(texture: GPUTexture | null | undefined): boolean {
  if (!texture) {
    return false;
  }
  const width = texture.width;
  return (
    texture.dimension === "3d" &&
    texture.format === "rgba8unorm" &&
    texture.sampleCount === 1 &&
    Number.isSafeInteger(width) &&
    width > 0 &&
    (width & (width - 1)) === 0 &&
    texture.height === width &&
    texture.depthOrArrayLayers === width &&
    texture.mipLevelCount === Math.log2(width) + 1 &&
    (texture.usage & GPUTextureUsage.TEXTURE_BINDING) !== 0
  );
}
function coherentFrame(
  frame: CloudSpatialProxyBridgeFrame,
  context: CloudSpatialProxyBridgeContext,
): boolean {
  const noise = frame.noise,
    typed =
      (frame.selectedDefinesExt & ShaderDefineExt.CLOUD_WEATHER_MATERIAL) !== 0;
  const publication = frame.publication,
    mandatory =
      CLOUD_QF_NOISE_BAKED | CLOUD_QF_HIGH_PRECISION | CLOUD_QF_PLANET_DENSITY;
  const shape = frame.perlinWorley
    ? noise?.shapePWSampleView
    : noise?.shapeSampleView;
  const texture = frame.perlinWorley
    ? noise?.shapePWTexture
    : noise?.shapeTexture;
  return (
    context._device === frame.device &&
    !!context.webgpuPipelineCache &&
    typeof context.enqueueAfterCommandEncoderSubmit === "function" &&
    !!frame.selectedPipeline &&
    !frame.preview &&
    frame.sourceCurrent() &&
    frame.selectedDefinesHi === frame.requestedDefinesHi &&
    frame.selectedDefinesExt === frame.requestedDefinesExt &&
    !!publication &&
    Number.isSafeInteger(publication.width) &&
    publication.width > 0 &&
    Number.isSafeInteger(publication.height) &&
    publication.height > 0 &&
    publication.bytes instanceof Uint8Array &&
    publication.bytes.byteLength ===
      publication.width * publication.height * 4 &&
    Number.isSafeInteger(publication.contentVersion) &&
    publication.contentVersion >= 0 &&
    Number.isFinite(publication.timeMs) &&
    !!frame.noiseOwner &&
    !!noise &&
    completeNoise(texture) &&
    completeNoise(noise.detailTexture) &&
    frame.shapeView === shape &&
    frame.detailView === noise.detailSampleView &&
    frame.noiseSampler === noise.sampler3d &&
    (!frame.typedRequested ||
      (typed && frame.materialActive && frame.materialCoherent)) &&
    (!typed ||
      (frame.materialActive &&
        frame.materialCoherent &&
        !!frame.materialBuffer &&
        frame.materialBuffer.size >= 160)) &&
    // The ordinary recipe does not yet establish the joint producer layout axis.
    frame.config.cloudSpatialProxyJointDecks !== true &&
    (frame.selectedDefinesHi &
      (ShaderDefineHi.CLOUD_JOINT_SPATIAL_PROXY |
        ShaderDefineHi.CLOUD_WEATHER_TRANSITION)) ===
      0 &&
    frame.data.length === CLOUD_UNIFORM_LAYOUT_FLOATS &&
    frame.data.every(Number.isFinite) &&
    frame.data[175] === 0 &&
    (frame.data[74] & mandatory) === mandatory &&
    ((frame.data[74] & CLOUD_QF_MULTI_DECK) === 0 ||
      (frame.selectedDefinesHi & ShaderDefineHi.CLOUD_WEATHER_POPULATIONS) !==
        0) &&
    frame.bindings.uniform.device === frame.device &&
    frame.bindings.uniform.resourceGeneration === frame.resourceGeneration &&
    frame.bindings.uniform.offset === 0 &&
    frame.bindings.uniform.byteLength === mainUniformBytes &&
    frame.bindings.uniform.buffer.size >= mainUniformBytes &&
    frame.state.main.targets.length === 1 &&
    frame.state.mask.targets.length === 1 &&
    frame.state.mask.targets[0].format === "r8unorm"
  );
}
function bindingEntries(
  candidate: RootSpatialCandidate,
  pair: NonNullable<ReturnType<RootSpatialCandidate["binding"]>>,
  color: GPUTextureView,
  frame: CloudSpatialProxyBridgeBindings,
): GPUBindGroupEntry[] | null {
  const inputs = candidate.request.inputs;
  const values = new Map<number, GPUBindingResource>([
    [0, color],
    [1, frame.depth],
    [2, frame.mainSampler],
    [3, { buffer: frame.uniform.buffer, offset: 0, size: mainUniformBytes }],
    [4, inputs.weather],
    [5, inputs.weatherSampler],
    [6, inputs.shape],
    [7, inputs.detail],
    [8, inputs.noiseSampler],
    [9, frame.skyView],
    [10, frame.multipleScatter],
    [11, frame.transmittance],
    [12, frame.lutSampler],
    [27, pair.view],
    [28, { buffer: pair.uniform, offset: 0, size: pair.uniform.size }],
  ]);
  if (candidate.gpu.flow) {
    values.set(15, { buffer: candidate.gpu.flow });
  }
  if (inputs.materialBuffer) {
    values.set(31, { buffer: inputs.materialBuffer });
  }
  const entries: GPUBindGroupEntry[] = [];
  for (const entry of candidate.program.bindings) {
    if (entry.group !== 0) {
      return null;
    }
    const resource = values.get(entry.binding);
    if (!resource) {
      return null;
    }
    if (entry.entry.buffer) {
      if (!("buffer" in resource)) {
        return null;
      }
      const buffer = resource.buffer,
        size = resource.size ?? buffer.size - (resource.offset ?? 0);
      const storage =
        entry.entry.buffer.type === "read-only-storage" ||
        entry.entry.buffer.type === "storage";
      if (
        size < (entry.entry.buffer.minBindingSize ?? 0) ||
        (buffer.usage &
          (storage ? GPUBufferUsage.STORAGE : GPUBufferUsage.UNIFORM)) ===
          0
      ) {
        return null;
      }
    }
    entries.push(Object.freeze({ binding: entry.binding, resource }));
  }
  return entries;
}
/** Coordinates optional spatial preparation without extending a frame lease into a source epoch. @private */
export class CloudSpatialProxyRootBridge {
  /** Explicit recovery for detached owners; no automatic retry is scheduled. */
  static retryRetired(context?: object): number {
    let failure: unknown;
    for (const bridge of [...retiringBridges]) {
      if (context !== undefined && bridge.context !== context) {
        continue;
      }
      try {
        bridge.retryRetirement();
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure !== undefined) {
      throw failure;
    }
    let remaining = 0;
    for (const bridge of retiringBridges) {
      if (context === undefined || bridge.context === context) {
        remaining++;
      }
    }
    return remaining;
  }
  private modules: Modules | null = null;
  private loading: Promise<void> | null = null;
  private loadSerial = 0;
  private failedLoad = false;
  private unit: Unit | null = null;
  private readonly retired = new Set<Unit>();
  private readonly identities = new WeakMap<object, number>();
  private nextIdentity = 1;
  private disposed = false;
  private mutating = false;
  private pipelinePending = false;
  error: unknown;
  cleanupError: unknown;
  private readonly context: CloudSpatialProxyBridgeContext;
  private readonly retire: CloudResourceRetire;
  private readonly loader: () => Promise<Modules>;
  constructor(
    context: CloudSpatialProxyBridgeContext,
    retire: CloudResourceRetire,
    loader: () => Promise<Modules> = loadModules,
  ) {
    this.context = context;
    this.retire = retire;
    this.loader = loader;
  }
  get needsFrame(): boolean {
    return (
      !this.disposed &&
      (!!this.loading ||
        !!this.unit?.adapter.needsFrame ||
        this.pipelinePending)
    );
  }
  get retainedForRetirement(): boolean {
    return retiringBridges.has(this);
  }
  private identity(value: object | undefined): number {
    if (!value) {
      return 0;
    }
    let result = this.identities.get(value);
    if (result === undefined) {
      result = this.nextIdentity++;
      this.identities.set(value, result);
    }
    return result;
  }
  private prune(): void {
    for (const unit of this.retired) {
      if (unit.retirementComplete && !unit.adapter.retainedForRetirement) {
        this.retired.delete(unit);
      }
    }
    if (this.disposed && this.retired.size === 0) {
      retiringBridges.delete(this);
    }
  }
  private retireUnit(): void {
    const unit = this.unit;
    this.unit = null;
    this.pipelinePending = false;
    if (!unit) {
      return;
    }
    this.retired.add(unit);
    unit.epoch.invalidate();
    for (const cleanup of [
      () => unit.pipelines.destroy(),
      () => unit.adapter.destroy(),
    ]) {
      try {
        cleanup();
      } catch (error) {
        this.cleanupError ??= error;
      }
    }
    unit.retirementComplete = true;
    this.prune();
  }
  cancel(): void {
    const previous = this.mutating;
    this.mutating = true;
    try {
      ++this.loadSerial;
      this.loading = null;
      this.failedLoad = false;
      this.retireUnit();
      this.prune();
    } finally {
      this.mutating = previous;
    }
  }
  prepare(
    frame: CloudSpatialProxyBridgeFrame,
  ): CloudSpatialProxyBridgeFamily | null {
    if (this.disposed || this.mutating) {
      return null;
    }
    this.mutating = true;
    try {
      if (
        cloudSpatialProxyUnsupportedRequest(frame.config) ||
        (frame.config.cloudSpatialHlod !== true &&
          frame.config.cloudSpatialImpostor !== true) ||
        !coherentFrame(frame, this.context)
      ) {
        this.cancel();
        return null;
      }
      const budget = layoutBudget(frame.detailedLayoutEntries, frame.device);
      if (!budget) {
        this.cancel();
        return null;
      }
      if (
        this.unit &&
        (this.unit.device !== frame.device ||
          this.unit.generation !== frame.resourceGeneration)
      ) {
        this.retireUnit();
      }
      if (!this.modules) {
        if (!this.loading && !this.failedLoad) {
          const serial = ++this.loadSerial,
            device = frame.device;
          this.loading = Promise.resolve()
            .then(() => {
              if (
                this.disposed ||
                this.loadSerial !== serial ||
                this.context._device !== device
              ) {
                return null;
              }
              return this.loader();
            })
            .then(
              (modules) => {
                if (!this.disposed && this.loadSerial === serial) {
                  this.loading = null;
                  if (modules && this.context._device === device) {
                    this.modules = modules;
                  }
                }
              },
              (error) => {
                if (!this.disposed && this.loadSerial === serial) {
                  this.error = error;
                  this.failedLoad = true;
                  this.loading = null;
                }
              },
            );
        }
        return null;
      }
      const modules = this.modules;
      if (!this.unit) {
        let unit: Unit | null = null;
        const retire: CloudResourceRetire = (resource, done, failed) =>
          this.retire(
            resource,
            () => {
              try {
                done();
              } finally {
                this.prune();
              }
            },
            () => {
              try {
                failed?.();
              } finally {
                this.prune();
              }
            },
          );
        unit = {
          device: frame.device,
          generation: frame.resourceGeneration,
          retirementComplete: false,
          witness: null,
          epoch: new modules.epoch.CloudSpatialProxyRootEpoch(),
          adapter: new modules.adapter.CloudSpatialProxyRootAdapter(
            frame.device,
            retire,
          ),
          pipelines: new modules.pipelines.CloudSpatialProxyPipelines(
            frame.device,
            this.context.webgpuPipelineCache!,
            () =>
              unit !== null &&
              !this.disposed &&
              this.unit === unit &&
              this.context._device === unit.device,
          ),
        };
        this.unit = unit;
      }
      const unit = this.unit,
        noise = frame.noise!,
        texture = frame.perlinWorley
          ? noise.shapePWTexture!
          : noise.shapeTexture;
      if (cloudSpatialProxyUnsupportedRequest(frame.config)) {
        this.cancel();
        return null;
      }
      const options = modules.options.cloudSpatialProxyRootOptions(
        frame.config,
      );
      const domain = options.cloudSpatialProxyFormedDomain;
      const domainGuard = domain ? Array.from(domain) : null;
      const optionCurrent = (): boolean =>
        (frame.config.cloudSpatialProxyFormedMoments === true) ===
          (options.cloudSpatialProxyFormedMoments === true) &&
        (!options.cloudSpatialProxyFormedMoments ||
          (frame.config.cloudSpatialProxyFormedDomain === domain &&
            !!domain &&
            !!domainGuard &&
            domain.length === 4 &&
            domain.every((value, index) =>
              Object.is(value, domainGuard[index]),
            ))) &&
        !cloudSpatialProxyUnsupportedRequest(frame.config);
      const captured = unit.epoch.capture({
        data: frame.data.slice(),
        wind: Object.freeze([...frame.wind]) as readonly [
          number,
          number,
          number,
        ],
        options,
        inputs: {
          device: frame.device,
          resourceGeneration: frame.resourceGeneration,
          source: frame.source,
          definesHi: frame.selectedDefinesHi,
          definesExt: frame.selectedDefinesExt,
          sampledTextures: budget.textures,
          storageBuffers: budget.storage,
          shape: frame.shapeView,
          detail: frame.detailView,
          noiseSampler: frame.noiseSampler,
          shapeKey: texture,
          detailKey: noise.detailTexture,
          noiseGeneration: this.identity(texture),
          weather: frame.weatherView,
          weatherSampler: frame.weatherSampler,
          publication: frame.publication!,
          materialBuffer: frame.materialBuffer,
          materialGeneration: this.identity(frame.materialBuffer),
          typedMaterials:
            (frame.selectedDefinesExt &
              ShaderDefineExt.CLOUD_WEATHER_MATERIAL) !==
            0,
          populations:
            (frame.selectedDefinesHi &
              ShaderDefineHi.CLOUD_WEATHER_POPULATIONS) !==
            0,
          vertical:
            (frame.selectedDefinesHi &
              ShaderDefineHi.CLOUD_WEATHER_VERTICAL) !==
            0,
          geographic:
            (frame.selectedDefinesHi & ShaderDefineHi.CLOUD_GEOGRAPHIC_WIND) !==
            0,
          transition: false,
        },
      });
      if (!captured) {
        this.retireUnit();
        return null;
      }
      const external = (): boolean => frame.sourceCurrent() && optionCurrent();
      if (!unit.witness || unit.witness.epoch !== captured.inputs.current) {
        const witness = {
          epoch: captured.inputs.current,
          external,
          current: (): boolean => {
            try {
              return (
                !this.disposed &&
                this.unit === unit &&
                this.context._device === unit.device &&
                witness.epoch() &&
                witness.external()
              );
            } catch {
              return false;
            }
          },
        };
        unit.witness = witness;
      } else {
        unit.witness.external = external;
      }
      const request = Object.freeze({
        ...captured,
        inputs: Object.freeze({
          ...captured.inputs,
          current: unit.witness.current,
        }),
      });
      const encoderCurrent = frame.encoderCurrent.bind(frame);
      const candidate = unit.adapter.prepare({
        request,
        noise: {
          noiseOwner: frame.noiseOwner!,
          noise,
          perlinWorley: frame.perlinWorley,
          materialCoherent: frame.materialCoherent,
        },
        context: this.context,
        frame: { scope: frame.scope, number: frame.frameNumber },
        viewKey: frame.viewKey,
        encoderCurrent,
      });
      if (!candidate) {
        this.pipelinePending = false;
        return null;
      }
      const selected = unit.pipelines.prepare(
        true,
        candidate.program,
        frame.state.main.targets[0].format,
        frame.state.mask.targets[0].format,
        frame.state,
      );
      if (unit.pipelines.error !== undefined) {
        this.error = unit.pipelines.error;
      }
      this.pipelinePending =
        !!selected &&
        (!selected.main || !selected.mask) &&
        !unit.pipelines.error;
      if (
        !selected?.main ||
        !selected.mask ||
        selected.bindGroupLayouts.length !== 1
      ) {
        return null;
      }
      const bindings = Object.freeze({
        ...frame.bindings,
        uniform: Object.freeze({ ...frame.bindings.uniform }),
      });
      const main = selected.main,
        mask = selected.mask,
        layout = selected.bindGroupLayouts[0];
      const groups = new WeakMap<
        GPUCommandEncoder,
        Map<GPUTextureView, CloudSpatialProxyBridgeDraw>
      >();
      const current = (): boolean =>
        !this.disposed &&
        this.unit === unit &&
        this.context._device === unit.device &&
        candidate.current();
      return Object.freeze({
        mainPipeline: main,
        maskPipeline: mask,
        definesHi: candidate.program.definesHi,
        definesExt: candidate.program.definesExt,
        current,
        forEncoder: (
          encoder: GPUCommandEncoder,
          color: GPUTextureView,
        ): CloudSpatialProxyBridgeDraw | null => {
          if (!current() || !encoderCurrent(encoder)) {
            return null;
          }
          const prior = groups.get(encoder)?.get(color);
          if (prior) {
            return prior;
          }
          const pair = candidate.binding(this.context, encoder);
          if (!pair || !current()) {
            return null;
          }
          const entries = bindingEntries(candidate, pair, color, bindings);
          if (!entries) {
            return null;
          }
          try {
            const group = unit.device.createBindGroup({
              label: "Cloud spatial main/mask inputs",
              layout,
              entries,
            });
            if (!current() || !encoderCurrent(encoder)) {
              return null;
            }
            const draw = Object.freeze({
              mainPipeline: main,
              maskPipeline: mask,
              bindGroup: group,
              entries: Object.freeze(entries),
              view: pair.view,
              query: pair.uniform,
            });
            let colors = groups.get(encoder);
            if (!colors) {
              colors = new Map();
              groups.set(encoder, colors);
            }
            colors.set(color, draw);
            return draw;
          } catch (error) {
            this.error = error;
            return null;
          }
        },
      });
    } catch (error) {
      this.error = error;
      this.cancel();
      return null;
    } finally {
      this.mutating = false;
      this.prune();
    }
  }
  releaseView(viewKey: object): void {
    const previous = this.mutating;
    this.mutating = true;
    try {
      this.unit?.adapter.releaseView(viewKey);
      this.prune();
    } finally {
      this.mutating = previous;
    }
  }
  retryRetirement(): void {
    const previous = this.mutating;
    this.mutating = true;
    try {
      let failure: unknown;
      for (const unit of [...this.retired, ...(this.unit ? [this.unit] : [])]) {
        try {
          unit.adapter.retryRetirement();
        } catch (error) {
          failure ??= error;
        }
      }
      this.prune();
      if (failure !== undefined) {
        throw failure;
      }
    } finally {
      this.mutating = previous;
    }
  }
  destroy(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    retiringBridges.add(this);
    this.cancel();
    if (this.cleanupError !== undefined) {
      throw this.cleanupError;
    }
  }
}
