/// <reference types="@webgpu/types" />
import {
  isDeviceReverseZ,
  resolveSceneDepthStencil,
} from "./WebGPUDepthConfig.js";
import {
  MODEL_TOPOLOGY_TRIANGLE_LIST,
  modelPrimitiveState,
  type ModelTopologyRealization,
} from "./WebGPUModelTopology.js";
import {
  ALPHA_BLEND,
  ALPHA_MASK,
  createVertexBufferLayout,
} from "./WebGPUModelVertexAndColorBuilders.js";
import { makeSceneFBTargets } from "./WebGPUSceneFBTargetHelpers.js";

export function clampToPickFormat(format: GPUTextureFormat): GPUTextureFormat {
  return format === "bgra8unorm" || format === "rgba8unorm"
    ? format
    : "rgba8unorm";
}

export function createPickPipeline(
  device: GPUDevice,
  shaderModule: GPUShaderModule,
  pipelineLayout: GPUPipelineLayout,
  presentationFormat: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  alphaMode: number,
  doubleSided: boolean,
  hasTexCoord1: boolean,
  hasFeatureId0: boolean,
  hasMetadata: number | boolean = false,
  topology: ModelTopologyRealization = MODEL_TOPOLOGY_TRIANGLE_LIST,
  pickLogActive: boolean = false,
  allowClipping: boolean = true,
  allowBatchDiscard: boolean = true,
  onWallTimeMs?: (elapsedMs: number) => void,
  packNormalsTangentsOverride?: boolean,
  frontFace?: GPUFrontFace,
): GPURenderPipeline {
  const cullMode = doubleSided ? "none" : "back";
  const isBlend = alphaMode === 2;
  const label = `Model PBR pick [alpha=${alphaMode},ds=${doubleSided}]${
    pickLogActive ? " [ld]" : ""
  }`;
  //>>includeStart('debug', pragmas.debug);
  const pickPipelineBuildStart = performance.now();
  //>>includeEnd('debug');
  const pipeline = device.createRenderPipeline({
    label,
    layout: pipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexMain",
      buffers: createVertexBufferLayout(
        hasTexCoord1,
        hasFeatureId0,
        hasMetadata,
        device,
        packNormalsTangentsOverride,
      ),
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentPickMain",
      constants: {
        OVR_ALLOW_ALPHA_MASK: alphaMode === ALPHA_MASK ? 1 : 0,
        OVR_ALLOW_ALPHA_BLEND_DISCARD: alphaMode === ALPHA_BLEND ? 1 : 0,
        OVR_ALLOW_CLIPPING: allowClipping ? 1 : 0,
        OVR_ALLOW_BATCH_DISCARD: allowBatchDiscard ? 1 : 0,
      },
      targets: [{ format: presentationFormat }],
    },
    primitive: modelPrimitiveState(topology, cullMode, frontFace),
    depthStencil: resolveSceneDepthStencil(device, {
      format: depthFormat,
      depthWriteEnabled: !isBlend,
      depthCompare: "less-equal",
    }),
  });
  //>>includeStart('debug', pragmas.debug);
  if (onWallTimeMs) {
    onWallTimeMs(performance.now() - pickPipelineBuildStart);
  }
  //>>includeEnd('debug');
  return pipeline;
}

export function createSnapPipeline(
  device: GPUDevice,
  shaderModule: GPUShaderModule,
  pipelineLayout: GPUPipelineLayout,
  snapFormat: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  alphaMode: number,
  doubleSided: boolean,
  hasTexCoord1: boolean,
  hasFeatureId0: boolean,
  hasMetadata: number | boolean = false,
  topology: ModelTopologyRealization = MODEL_TOPOLOGY_TRIANGLE_LIST,
  pickLogActive: boolean = false,
  allowClipping: boolean = true,
  allowBatchDiscard: boolean = true,
  packNormalsTangentsOverride?: boolean,
  frontFace?: GPUFrontFace,
): GPURenderPipeline {
  const cullMode = doubleSided ? "none" : "back";
  const isBlend = alphaMode === 2;
  const label = `Model PBR snap [alpha=${alphaMode},ds=${doubleSided}] [sf=${snapFormat}]${
    pickLogActive ? " [ld]" : ""
  }`;
  return device.createRenderPipeline({
    label,
    layout: pipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexMain",
      buffers: createVertexBufferLayout(
        hasTexCoord1,
        hasFeatureId0,
        hasMetadata,
        device,
        packNormalsTangentsOverride,
      ),
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentSnapMain",
      constants: {
        OVR_ALLOW_ALPHA_MASK: alphaMode === ALPHA_MASK ? 1 : 0,
        OVR_ALLOW_ALPHA_BLEND_DISCARD: alphaMode === ALPHA_BLEND ? 1 : 0,
        OVR_ALLOW_CLIPPING: allowClipping ? 1 : 0,
        OVR_ALLOW_BATCH_DISCARD: allowBatchDiscard ? 1 : 0,
      },
      targets: [{ format: snapFormat }],
    },
    primitive: modelPrimitiveState(topology, cullMode, frontFace),
    depthStencil: resolveSceneDepthStencil(device, {
      format: depthFormat,
      depthWriteEnabled: !isBlend,
      depthCompare: "less-equal",
    }),
  });
}

export function createPickMetadataPipeline(
  device: GPUDevice,
  shaderModule: GPUShaderModule,
  pipelineLayout: GPUPipelineLayout,
  presentationFormat: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  alphaMode: number,
  doubleSided: boolean,
  hasTexCoord1: boolean,
  hasFeatureId0: boolean,
  hasMetadata: number | boolean = false,
  topology: ModelTopologyRealization = MODEL_TOPOLOGY_TRIANGLE_LIST,
  pickLogActive: boolean = false,
  allowClipping: boolean = true,
  allowBatchDiscard: boolean = true,
  packNormalsTangentsOverride?: boolean,
  frontFace?: GPUFrontFace,
): GPURenderPipeline {
  const cullMode = doubleSided ? "none" : "back";
  const isBlend = alphaMode === 2;
  return device.createRenderPipeline({
    label: `Model PBR pick-metadata [alpha=${alphaMode},ds=${doubleSided}]${
      pickLogActive ? " [ld]" : ""
    }`,
    layout: pipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexMain",
      buffers: createVertexBufferLayout(
        hasTexCoord1,
        hasFeatureId0,
        hasMetadata,
        device,
        packNormalsTangentsOverride,
      ),
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentPickMetadataMain",
      constants: {
        OVR_ALLOW_ALPHA_MASK: alphaMode === ALPHA_MASK ? 1 : 0,
        OVR_ALLOW_ALPHA_BLEND_DISCARD: alphaMode === ALPHA_BLEND ? 1 : 0,
        OVR_ALLOW_CLIPPING: allowClipping ? 1 : 0,
        OVR_ALLOW_BATCH_DISCARD: allowBatchDiscard ? 1 : 0,
      },
      targets: [{ format: presentationFormat }],
    },
    primitive: modelPrimitiveState(topology, cullMode, frontFace),
    depthStencil: resolveSceneDepthStencil(device, {
      format: depthFormat,
      depthWriteEnabled: !isBlend,
      depthCompare: "less-equal",
    }),
  });
}

export function createCapturePipeline(
  device: GPUDevice,
  shaderModule: GPUShaderModule,
  pipelineLayout: GPUPipelineLayout,
  faceFormat: GPUTextureFormat,
  doubleSided: boolean,
  hasTexCoord1: boolean,
  hasFeatureId0: boolean,
  hasMetadata: number | boolean = false,
  topology: ModelTopologyRealization = MODEL_TOPOLOGY_TRIANGLE_LIST,
  packNormalsTangentsOverride?: boolean,
  frontFace?: GPUFrontFace,
): GPURenderPipeline {
  return device.createRenderPipeline({
    label: `Model PBR capture [face=${faceFormat},ds=${doubleSided}]`,
    layout: pipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexMain",
      buffers: createVertexBufferLayout(
        hasTexCoord1,
        hasFeatureId0,
        hasMetadata,
        device,
        packNormalsTangentsOverride,
      ),
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentMain",
      targets: [{ format: faceFormat, writeMask: 0xf }],
    },
    primitive: modelPrimitiveState(topology, "none", frontFace),
    depthStencil: {
      format: "depth24plus",
      depthWriteEnabled: true,
      depthCompare: "less-equal",
    },
  });
}

export function createPickHoverPipeline(
  device: GPUDevice,
  shaderModule: GPUShaderModule,
  pipelineLayout: GPUPipelineLayout,
  presentationFormat: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  doubleSided: boolean,
  hasTexCoord1: boolean,
  hasFeatureId0: boolean,
  hasMetadata: number | boolean = false,
  topology: ModelTopologyRealization = MODEL_TOPOLOGY_TRIANGLE_LIST,
  pickLogActive: boolean = false,
  packNormalsTangentsOverride?: boolean,
  frontFace?: GPUFrontFace,
): GPURenderPipeline {
  const cullMode = doubleSided ? "none" : "back";
  const label = `Model PBR pick-hover [BLEND,ds=${doubleSided}]${
    pickLogActive ? " [ld]" : ""
  }`;
  return device.createRenderPipeline({
    label,
    layout: pipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexMain",
      buffers: createVertexBufferLayout(
        hasTexCoord1,
        hasFeatureId0,
        hasMetadata,
        device,
        packNormalsTangentsOverride,
      ),
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentPickHoverMain",
      targets: [{ format: presentationFormat }],
    },
    primitive: modelPrimitiveState(topology, cullMode, frontFace),
    depthStencil: resolveSceneDepthStencil(device, {
      format: depthFormat,
      depthWriteEnabled: true,
      depthCompare: "less-equal",
    }),
  });
}

export function createPickPrecisePass1Pipeline(
  device: GPUDevice,
  shaderModule: GPUShaderModule,
  pipelineLayout: GPUPipelineLayout,
  presentationFormat: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  doubleSided: boolean,
  hasTexCoord1: boolean,
  hasFeatureId0: boolean,
  hasMetadata: number | boolean = false,
  topology: ModelTopologyRealization = MODEL_TOPOLOGY_TRIANGLE_LIST,
  pickLogActive: boolean = false,
  packNormalsTangentsOverride?: boolean,
  frontFace?: GPUFrontFace,
): GPURenderPipeline {
  const cullMode = doubleSided ? "none" : "back";
  const label = `Model PBR pick-precise pass1 [BLEND,ds=${doubleSided}]${
    pickLogActive ? " [ld]" : ""
  }`;
  const hasStencil =
    depthFormat === "depth24plus-stencil8" ||
    depthFormat === "depth32float-stencil8";
  const stencilState: Partial<GPUDepthStencilState> = hasStencil
    ? {
        stencilFront: {
          compare: "always",
          failOp: "keep",
          depthFailOp: "keep",
          passOp: "replace",
        },
        stencilBack: {
          compare: "always",
          failOp: "keep",
          depthFailOp: "keep",
          passOp: "replace",
        },
        stencilReadMask: 0xff,
        stencilWriteMask: 0xff,
      }
    : {};
  return device.createRenderPipeline({
    label,
    layout: pipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexMain",
      buffers: createVertexBufferLayout(
        hasTexCoord1,
        hasFeatureId0,
        hasMetadata,
        device,
        packNormalsTangentsOverride,
      ),
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentPickMain",
      targets: [{ format: presentationFormat, writeMask: 0 }],
    },
    primitive: modelPrimitiveState(topology, cullMode, frontFace),
    depthStencil: resolveSceneDepthStencil(device, {
      format: depthFormat,
      depthWriteEnabled: true,
      depthCompare: "less-equal",
      ...stencilState,
    }),
  });
}

export function createPickPrecisePass2Pipeline(
  device: GPUDevice,
  shaderModule: GPUShaderModule,
  pipelineLayout: GPUPipelineLayout,
  presentationFormat: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  doubleSided: boolean,
  hasTexCoord1: boolean,
  hasFeatureId0: boolean,
  hasMetadata: number | boolean = false,
  topology: ModelTopologyRealization = MODEL_TOPOLOGY_TRIANGLE_LIST,
  pickLogActive: boolean = false,
  packNormalsTangentsOverride?: boolean,
  frontFace?: GPUFrontFace,
): GPURenderPipeline {
  const cullMode = doubleSided ? "none" : "back";
  const label = `Model PBR pick-precise pass2 [BLEND,ds=${doubleSided}]${
    pickLogActive ? " [ld]" : ""
  }`;
  const hasStencil =
    depthFormat === "depth24plus-stencil8" ||
    depthFormat === "depth32float-stencil8";
  const stencilState: Partial<GPUDepthStencilState> = hasStencil
    ? {
        stencilFront: {
          compare: "equal",
          failOp: "keep",
          depthFailOp: "keep",
          passOp: "keep",
        },
        stencilBack: {
          compare: "equal",
          failOp: "keep",
          depthFailOp: "keep",
          passOp: "keep",
        },
        stencilReadMask: 0xff,
        stencilWriteMask: 0xff,
      }
    : {};
  return device.createRenderPipeline({
    label,
    layout: pipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexMain",
      buffers: createVertexBufferLayout(
        hasTexCoord1,
        hasFeatureId0,
        hasMetadata,
        device,
        packNormalsTangentsOverride,
      ),
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentPickMain",
      targets: [{ format: presentationFormat }],
    },
    primitive: modelPrimitiveState(topology, cullMode, frontFace),
    depthStencil: resolveSceneDepthStencil(device, {
      format: depthFormat,
      depthWriteEnabled: false,
      depthCompare: "equal",
      ...stencilState,
    }),
  });
}

export function createVelocityPipeline(
  device: GPUDevice,
  shaderModule: GPUShaderModule,
  pipelineLayout: GPUPipelineLayout,
  depthFormat: GPUTextureFormat,
  alphaMode: number,
  doubleSided: boolean,
  hasTexCoord1: boolean,
  hasFeatureId0: boolean,
  sampleCount: number = 1,
  hasMetadata: number | boolean = false,
  topology: ModelTopologyRealization = MODEL_TOPOLOGY_TRIANGLE_LIST,
  allowClipping: boolean = true,
  allowBatchDiscard: boolean = true,
  packNormalsTangentsOverride?: boolean,
  frontFace?: GPUFrontFace,
): GPURenderPipeline {
  void sampleCount;
  const cullMode = doubleSided ? "none" : "back";
  const label = `Model PBR velocity [alpha=${alphaMode},ds=${doubleSided}]`;
  return device.createRenderPipeline({
    label,
    layout: pipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "velocityVertexMain",
      buffers: createVertexBufferLayout(
        hasTexCoord1,
        hasFeatureId0,
        hasMetadata,
        device,
        packNormalsTangentsOverride,
      ),
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentVelocityMain",
      constants: {
        OVR_ALLOW_ALPHA_MASK: alphaMode === ALPHA_MASK ? 1 : 0,
        OVR_ALLOW_CLIPPING: allowClipping ? 1 : 0,
        OVR_ALLOW_BATCH_DISCARD: allowBatchDiscard ? 1 : 0,
      },
      targets: [{ format: "rg16float" }],
    },
    primitive: modelPrimitiveState(topology, cullMode, frontFace),
    depthStencil: resolveSceneDepthStencil(device, {
      format: depthFormat,
      depthWriteEnabled: false,
      depthCompare: "less-equal",
    }),
  });
}

export function createClassificationPipeline(
  device: GPUDevice,
  shaderModule: GPUShaderModule,
  pipelineLayout: GPUPipelineLayout,
  presentationFormat: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  alphaMode: number,
  doubleSided: boolean,
  hasTexCoord1: boolean,
  hasFeatureId0: boolean,
  sampleCount: number = 1,
  hasMetadata: number | boolean = false,
  topology: ModelTopologyRealization = MODEL_TOPOLOGY_TRIANGLE_LIST,
  packNormalsTangentsOverride?: boolean,
  frontFace?: GPUFrontFace,
): GPURenderPipeline {
  const cullMode = doubleSided ? "none" : "back";
  const label = `Model classification [alpha=${alphaMode},ds=${doubleSided}]`;
  const blend: GPUBlendState = {
    color: {
      srcFactor: "src-alpha",
      dstFactor: "one-minus-src-alpha",
      operation: "add",
    },
    alpha: {
      srcFactor: "one",
      dstFactor: "one-minus-src-alpha",
      operation: "add",
    },
  };
  return device.createRenderPipeline({
    label,
    layout: pipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexMain",
      buffers: createVertexBufferLayout(
        hasTexCoord1,
        hasFeatureId0,
        hasMetadata,
        device,
        packNormalsTangentsOverride,
      ),
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentClassificationMain",
      constants: {
        OVR_REVERSE_Z: isDeviceReverseZ(device) ? 1 : 0,
      },
      targets: makeSceneFBTargets(presentationFormat, { blend }),
    },
    primitive: modelPrimitiveState(topology, cullMode, frontFace),
    depthStencil: resolveSceneDepthStencil(device, {
      format: depthFormat,
      depthWriteEnabled: false,
      depthCompare: "less-equal",
    }),
    multisample: sampleCount > 1 ? { count: sampleCount } : undefined,
  });
}
