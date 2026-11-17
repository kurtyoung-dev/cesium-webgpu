import { ShaderSourceId } from "./WebGPUShaderDefines.js";
import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";
import type { WebGPURenderPipelineCache } from "./WebGPURenderPipelineCache.js";
import type { CloudSpatialProxyConsumerProgram } from "./WebGPUCloudSpatialProxyConsumerProgram.js";
interface DeviceIdentity {
  sources: Map<string, number>;
  next: number;
}
const identities = new WeakMap<GPUDevice, DeviceIdentity>();
function identity(device: GPUDevice, source: string): number {
  let state = identities.get(device);
  if (!state) {
    state = { sources: new Map(), next: 1 };
    identities.set(device, state);
  }
  let id = state.sources.get(source);
  if (id === undefined) {
    if (state.next > 0xffffffff) {
      throw new RangeError("Cloud consumer source identity exhausted.");
    }
    id = state.next++;
    state.sources.set(source, id);
  }
  return id;
}
export interface CloudSpatialProxyPipelineState {
  readonly main: {
    readonly targets: readonly GPUColorTargetState[];
    readonly primitive?: GPUPrimitiveState;
    readonly multisample?: GPUMultisampleState;
    readonly depthStencil?: GPUDepthStencilState;
  };
  readonly mask: {
    readonly targets: readonly GPUColorTargetState[];
    readonly primitive?: GPUPrimitiveState;
    readonly multisample?: GPUMultisampleState;
    readonly depthStencil?: GPUDepthStencilState;
  };
}
interface Selection {
  readonly module: GPUShaderModule;
  readonly layout: GPUPipelineLayout;
  readonly bindGroupLayouts: readonly GPUBindGroupLayout[];
  readonly main: GPURenderPipeline | null;
  readonly mask: GPURenderPipeline | null;
}
/** Maintains optional visible and mask pipelines without changing detailed shadows. @private */
export class CloudSpatialProxyPipelines {
  private readonly modules: WebGPUShaderModuleCache;
  private readonly layouts = new Map<
    string,
    { layout: GPUPipelineLayout; groups: GPUBindGroupLayout[] }
  >();
  private readonly requests = new Map<
    string,
    { main: GPURenderPipeline | null; mask: GPURenderPipeline | null }
  >();
  private disposed = false;
  private generation = 0;
  error: unknown;
  constructor(
    readonly device: GPUDevice,
    private readonly pipelines: WebGPURenderPipelineCache,
    private readonly current: () => boolean,
  ) {
    this.modules = new WebGPUShaderModuleCache(device);
  }
  prepare(
    enabled: boolean,
    program: CloudSpatialProxyConsumerProgram,
    format: GPUTextureFormat,
    maskFormat: GPUTextureFormat,
    state: CloudSpatialProxyPipelineState = {
      main: { targets: [{ format }], primitive: { topology: "triangle-list" } },
      mask: {
        targets: [{ format: maskFormat }],
        primitive: { topology: "triangle-list" },
      },
    },
  ): Selection | null {
    if (!enabled || this.disposed || !this.current()) {
      return null;
    }
    const renderState = structuredClone(state);
    const sourceId = identity(this.device, program.source);
    const entries = structuredClone([...program.bindings]).sort(
      (a, b) => a.group - b.group || a.binding - b.binding,
    );
    const layoutKey = JSON.stringify(
      entries.map(({ group, binding, entry }) => [group, binding, entry]),
    );
    let layouts = this.layouts.get(layoutKey);
    if (!layouts) {
      const groups: GPUBindGroupLayout[] = [];
      const max = Math.max(0, ...entries.map((entry) => entry.group));
      for (let group = 0; group <= max; group++) {
        groups.push(
          this.device.createBindGroupLayout({
            label: "Cloud spatial consumer bindings",
            entries: entries
              .filter((entry) => entry.group === group)
              .map((entry) => entry.entry),
          }),
        );
      }
      layouts = {
        groups,
        layout: this.device.createPipelineLayout({ bindGroupLayouts: groups }),
      };
      this.layouts.set(layoutKey, layouts);
    }
    const module = this.modules.getOrCreate(
      ShaderSourceId.CLOUD_SPATIAL_PROXY_VIEW,
      program.source,
      0,
      "Cloud spatial consumer",
      sourceId,
      program.definesHi,
      program.definesExt,
    );
    const key = JSON.stringify([
      sourceId,
      layoutKey,
      program.definesHi,
      program.definesExt,
      format,
      maskFormat,
      renderState,
    ]);
    let ready = this.requests.get(key);
    if (!ready) {
      ready = { main: null, mask: null };
      this.requests.set(key, ready);
      const target = ready,
        generation = this.generation;
      for (const [kind, entryPoint] of [
        ["main", "fragmentMain"],
        ["mask", "fragmentCloudMaskMain"],
      ] as const) {
        const descriptor = {
          name: `Cloud spatial consumer ${sourceId}:${this.requests.size}:${
            kind
          }`,
          layout: layouts.layout,
          vertex: { module, entryPoint: "vertexMain" },
          fragment: {
            module,
            entryPoint,
            targets: [...renderState[kind].targets],
          },
          primitive:
            kind === "mask"
              ? {
                  ...renderState.mask.primitive,
                  topology: state.mask.primitive?.topology ?? "triangle-list",
                  cullMode: state.mask.primitive?.cullMode ?? "none",
                }
              : renderState.main.primitive,
          multisample: renderState[kind].multisample,
          depthStencil: renderState[kind].depthStencil,
          definesHi: program.definesHi,
          definesExt: program.definesExt,
        };
        target[kind] = this.pipelines.getPipelineSync(descriptor) ?? null;
        if (!target[kind]) {
          void this.pipelines.getPipeline(descriptor).then(
            (pipeline) => {
              if (
                !this.disposed &&
                this.generation === generation &&
                this.current() &&
                this.requests.get(key) === target
              ) {
                target[kind] = pipeline;
              }
            },
            (error) => {
              if (
                !this.disposed &&
                this.generation === generation &&
                this.current()
              ) {
                this.error = error;
              }
            },
          );
        }
      }
    }
    return Object.freeze({
      module,
      layout: layouts.layout,
      bindGroupLayouts: layouts.groups,
      main: ready.main,
      mask: ready.mask,
    });
  }
  destroy(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    ++this.generation;
    this.requests.clear();
    this.layouts.clear();
    this.modules.destroy();
  }
}
