/// <reference types="@webgpu/types" />
import Composite from "../../Shaders/WebGPU/Environment/CloudPrimaryComposite.js";
import {
  resolveCloudInverseCurrentVpRte,
  type CloudCache,
  type CloudPreparationLease,
} from "./WebGPUCloudCacheTypes.js";
import {
  cloudReconstructionVariantReady,
  ensureCloudAttachmentResources,
} from "./WebGPUCloudTemporalAndAttachments.js";
import { ShaderSourceId } from "./WebGPUShaderDefines.js";
import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";

export class CloudPrimaryReuseResources {
  private readonly device: GPUDevice;
  private readonly modules: WebGPUShaderModuleCache;
  private layout: GPUBindGroupLayout | null = null;
  private pipelineLayout: GPUPipelineLayout | null = null;
  private pipelines = new Map<GPUTextureFormat, GPURenderPipeline | null>();
  private groups: {
    scene: GPUTextureView;
    cloud: GPUTextureView;
    group: GPUBindGroup;
  }[] = [];
  private disposed = false;

  constructor(device: GPUDevice) {
    this.device = device;
    this.modules = new WebGPUShaderModuleCache(device);
  }

  getPipeline(
    context: CesiumGraphicsContext,
    format: GPUTextureFormat,
  ): GPURenderPipeline | null {
    if (this.disposed || context._device !== this.device) {
      return null;
    }
    const cache = context.webgpuPipelineCache;
    if (!cache) {
      return null;
    }
    if (this.pipelines.has(format)) {
      return this.pipelines.get(format) ?? null;
    }
    this.layout ??= this.device.createBindGroupLayout({
      label: "Cloud primary composition layout",
      entries: [0, 1].map((binding) => ({
        binding,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: "float" as const },
      })),
    });
    this.pipelineLayout ??= this.device.createPipelineLayout({
      bindGroupLayouts: [this.layout],
    });
    const module = this.modules.getOrCreate(
      ShaderSourceId.CLOUD_PRIMARY_COMPOSITE,
      Composite,
      0,
      "Cloud primary composition",
    );
    const descriptor = {
      name: `Cloud primary composition ${format}`,
      layout: this.pipelineLayout,
      vertex: { module, entryPoint: "vertexMain" },
      fragment: { module, entryPoint: "fragmentMain", targets: [{ format }] },
      primitive: { topology: "triangle-list" as const },
    };
    const ready = cache.getPipelineSync(descriptor) ?? null;
    this.pipelines.set(format, ready);
    if (!ready) {
      void cache.getPipeline(descriptor).then(
        (pipeline) => {
          if (!this.disposed && context._device === this.device) {
            this.pipelines.set(format, pipeline);
          }
        },
        (error: unknown) => {
          console.error(
            "Cloud primary composition pipeline creation failed.",
            error,
          );
        },
      );
    }
    return ready;
  }

  getBindGroup(scene: GPUTextureView, cloud: GPUTextureView): GPUBindGroup {
    const existing = this.groups.find(
      (value) => value.scene === scene && value.cloud === cloud,
    );
    if (existing) {
      return existing.group;
    }
    const group = this.device.createBindGroup({
      label: "Cloud primary composition",
      layout: this.layout!,
      entries: [
        { binding: 0, resource: scene },
        { binding: 1, resource: cloud },
      ],
    });
    // Two scene ping-pong views are sufficient; replaced targets must not grow
    // a device-lifetime list of obsolete texture views.
    if (this.groups.length === 2) {
      this.groups.shift();
    }
    this.groups.push({ scene, cloud, group });
    return group;
  }

  destroy(): void {
    this.disposed = true;
    this.groups.length = 0;
    this.pipelines.clear();
    this.pipelineLayout = null;
    this.layout = null;
  }
}

export interface PrimaryCloudReuseRuntime {
  readonly reuseEmitDepth: boolean;
  readonly reuseMarchPipeline: GPURenderPipeline | null;
  readonly reuseOwner: CloudPrimaryReuseResources | null;
  readonly reuseCompositePipeline: GPURenderPipeline | null;
  readonly reuseReady: boolean;
  reusedPrimary: boolean;
  reusedPrimaryDepth: boolean;
  primaryColorView: GPUTextureView | null;
}

export function resolveCloudPrimaryReuseEligibility(
  device: GPUDevice,
  frameState: CesiumFrameState,
  context: CesiumGraphicsContext,
  cache: CloudCache,
  config: CloudVolumetricsConfig,
  lease: CloudPreparationLease,
  captureRequested: boolean,
  halfResActive: boolean,
  temporalReprojectionSupported: boolean,
): { readonly reuseRequested: boolean; readonly reuseEmitDepth: boolean } {
  const us = frameState.context?.uniformState ?? context.uniformState;
  const primaryReuseRequested =
    captureRequested &&
    config.cloudReusePrimaryIntegral === true &&
    cache.executeSerial > 0 &&
    !cache.usingStartupPreview;
  let reuseEmitDepth = false;
  if (
    primaryReuseRequested &&
    halfResActive &&
    cache.reconstructionEnabled &&
    cache.attachmentsEnabled &&
    cache.halfView
  ) {
    const targetsReady =
      resolveCloudInverseCurrentVpRte(
        temporalReprojectionSupported,
        us?.inverseProjection,
        us?.inverseView,
      ) &&
      ensureCloudAttachmentResources(
        device,
        cache,
        cache.halfWidth,
        cache.halfHeight,
        cache.halfView,
        lease,
      );
    reuseEmitDepth = targetsReady && cloudReconstructionVariantReady(cache);
  }
  const reuseRequested =
    primaryReuseRequested && (!cache.reconstructionEnabled || reuseEmitDepth);
  return { reuseRequested, reuseEmitDepth };
}

export function finalizeCloudPrimaryReuse(
  context: CesiumGraphicsContext,
  device: GPUDevice,
  cache: CloudCache,
  halfResActive: boolean,
  reuseRequested: boolean,
  reuseEmitDepth: boolean,
  reuseMarchPipeline: GPURenderPipeline | null,
  outputFormat?: GPUTextureFormat,
): PrimaryCloudReuseRuntime {
  const reuseOwner =
    reuseRequested && !halfResActive
      ? (cache.primaryReuse ??= new CloudPrimaryReuseResources(device))
      : null;
  const reuseCompositePipeline =
    reuseOwner?.getPipeline(
      context,
      outputFormat ?? (context._canvasFormat || "bgra8unorm"),
    ) ?? null;
  const reuseReady =
    !!reuseMarchPipeline && (halfResActive || !!reuseCompositePipeline);
  return {
    reuseEmitDepth,
    reuseMarchPipeline,
    reuseOwner,
    reuseCompositePipeline,
    reuseReady,
    reusedPrimary: false,
    reusedPrimaryDepth: false,
    primaryColorView: null,
  };
}
