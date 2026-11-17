/// <reference types="@webgpu/types" />
import CloudNoiseBakeSource from "../../Shaders/WebGPU/Compute/CloudNoiseBake.js";
import CloudNoiseMipmapSource from "../../Shaders/WebGPU/Compute/CloudNoiseMipmap.js";

export interface CloudNoisePipelines {
  readonly device: GPUDevice;
  readonly bakeBindGroupLayout: GPUBindGroupLayout;
  readonly mipBindGroupLayout: GPUBindGroupLayout;
  readonly shapePipeline: GPUComputePipeline;
  readonly detailPipeline: GPUComputePipeline;
  readonly mipPipeline: GPUComputePipeline;
  readonly shapePWPipeline: GPUComputePipeline | null;
}

interface PipelineRequest {
  pending?: Promise<GPUComputePipeline>;
}

interface CloudNoisePipelineEntry {
  bakeModule: GPUShaderModule;
  bakeBindGroupLayout: GPUBindGroupLayout;
  bakeLayout: GPUPipelineLayout;
  mipModule: GPUShaderModule;
  mipBindGroupLayout: GPUBindGroupLayout;
  mipLayout: GPUPipelineLayout;
  shape: PipelineRequest;
  detail: PipelineRequest;
  mip: PipelineRequest;
  shapePW: PipelineRequest;
  base?: Promise<CloudNoisePipelines>;
  perlinWorley?: Promise<CloudNoisePipelines>;
}

const entries = new WeakMap<GPUDevice, CloudNoisePipelineEntry>();

function createEntry(device: GPUDevice): CloudNoisePipelineEntry {
  const bakeModule = device.createShaderModule({
    label: "CloudNoiseBake",
    code: CloudNoiseBakeSource,
  });
  // Both bake entry points share an explicit layout; each ignores the other
  // target. The optional shape variant uses the same storage formats.
  const bakeBindGroupLayout = device.createBindGroupLayout({
    label: "CloudNoise_BakeBGL",
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: {
          access: "write-only",
          format: "rgba8unorm",
          viewDimension: "3d",
        },
      },
      {
        binding: 1,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: {
          access: "write-only",
          format: "rgba8unorm",
          viewDimension: "3d",
        },
      },
    ],
  });
  const bakeLayout = device.createPipelineLayout({
    label: "CloudNoise_BakeLayout",
    bindGroupLayouts: [bakeBindGroupLayout],
  });
  const mipModule = device.createShaderModule({
    label: "CloudNoiseMipmap",
    code: CloudNoiseMipmapSource,
  });
  const mipBindGroupLayout = device.createBindGroupLayout({
    label: "CloudNoise_MipmapBGL",
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: "float", viewDimension: "3d" },
      },
      {
        binding: 1,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: {
          access: "write-only",
          format: "rgba8unorm",
          viewDimension: "3d",
        },
      },
    ],
  });
  const mipLayout = device.createPipelineLayout({
    label: "CloudNoise_MipmapLayout",
    bindGroupLayouts: [mipBindGroupLayout],
  });
  return {
    bakeModule,
    bakeBindGroupLayout,
    bakeLayout,
    mipModule,
    mipBindGroupLayout,
    mipLayout,
    shape: {},
    detail: {},
    mip: {},
    shapePW: {},
  };
}

function requestPipeline(
  device: GPUDevice,
  request: PipelineRequest,
  descriptor: GPUComputePipelineDescriptor,
): Promise<GPUComputePipeline> {
  if (request.pending) {
    return request.pending;
  }
  // Deferral also turns a synchronous API exception into the same observable
  // rejected request as an asynchronous compilation failure.
  const pending = Promise.resolve().then(() =>
    device.createComputePipelineAsync(descriptor),
  );
  request.pending = pending;
  void pending.catch(() => {
    // Keep successful and still-pending siblings when a caller retries one
    // failed entry point. Nothing retries until prepare is called again.
    if (request.pending === pending) {
      request.pending = undefined;
    }
  });
  return pending;
}

export function prepareCloudNoisePipelines(
  device: GPUDevice,
  perlinWorley: boolean = false,
): Promise<CloudNoisePipelines> {
  let entry = entries.get(device);
  if (!entry) {
    try {
      entry = createEntry(device);
      entries.set(device, entry);
    } catch (error: unknown) {
      const rejected = Promise.reject<CloudNoisePipelines>(error);
      void rejected.catch(() => {});
      return rejected;
    }
  }
  const current = entry;
  if (!current.base) {
    const base = Promise.all([
      requestPipeline(device, current.shape, {
        label: "CloudNoise_BakeShapePipeline",
        layout: current.bakeLayout,
        compute: { module: current.bakeModule, entryPoint: "bakeShape" },
      }),
      requestPipeline(device, current.detail, {
        label: "CloudNoise_BakeDetailPipeline",
        layout: current.bakeLayout,
        compute: { module: current.bakeModule, entryPoint: "bakeDetail" },
      }),
      requestPipeline(device, current.mip, {
        label: "CloudNoise_MipmapPipeline",
        layout: current.mipLayout,
        compute: {
          module: current.mipModule,
          entryPoint: "downsampleCloudNoiseMip",
        },
      }),
    ]).then(([shapePipeline, detailPipeline, mipPipeline]) =>
      Object.freeze({
        device,
        bakeBindGroupLayout: current.bakeBindGroupLayout,
        mipBindGroupLayout: current.mipBindGroupLayout,
        shapePipeline,
        detailPipeline,
        mipPipeline,
        shapePWPipeline: null,
      }),
    );
    current.base = base;
    void base.catch(() => {
      if (current.base === base) {
        current.base = undefined;
      }
    });
  }
  if (!perlinWorley) {
    return current.base;
  }
  if (!current.perlinWorley) {
    const variant = Promise.all([
      current.base,
      requestPipeline(device, current.shapePW, {
        label: "CloudNoise_BakeShapePWPipeline",
        layout: current.bakeLayout,
        compute: { module: current.bakeModule, entryPoint: "bakeShapePW" },
      }),
    ]).then(([base, shapePWPipeline]) =>
      Object.freeze({ ...base, shapePWPipeline }),
    );
    current.perlinWorley = variant;
    void variant.catch(() => {
      if (current.perlinWorley === variant) {
        current.perlinWorley = undefined;
      }
    });
  }
  return current.perlinWorley;
}
