/// <reference types="@webgpu/types" />
import {
  isDeviceReverseZ,
  resolveSceneDepthStencil,
} from "./WebGPUDepthConfig.js";
import { getDeviceRuntimeCapabilities } from "./WebGPUDeviceRuntimeCapabilities.js";
import {
  MODEL_TOPOLOGY_TRIANGLE_LIST,
  modelPrimitiveState,
  type ModelTopologyRealization,
} from "./WebGPUModelTopology.js";
import {
  SNORM_10_10_10_2_VERTEX_FORMAT,
  shouldPackModelNormalsTangents,
} from "./WebGPUModelVertexPacking.js";
import { makeSceneFBTargets } from "./WebGPUSceneFBTargetHelpers.js";

export const ALPHA_OPAQUE = 0;
export const ALPHA_MASK = 1;
export const ALPHA_BLEND = 2;

export function createVertexBufferLayout(
  hasTexCoord1: boolean = true,
  hasFeatureId0: boolean = true,
  metadataSlotMode: number | boolean = 0,
  device: GPUDevice | null = null,
  packNormalsTangentsOverride?: boolean,
): GPUVertexBufferLayout[] {
  const packNormalsTangents =
    packNormalsTangentsOverride ??
    shouldPackModelNormalsTangents(
      device,
      getDeviceRuntimeCapabilities(device).snorm1010102,
    );
  const layout: GPUVertexBufferLayout[] = [
    {
      arrayStride: 12,
      stepMode: "vertex",
      attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }],
    },
    {
      arrayStride: packNormalsTangents ? 4 : 12,
      stepMode: "vertex",
      attributes: [
        {
          shaderLocation: 1,
          offset: 0,
          format: packNormalsTangents
            ? SNORM_10_10_10_2_VERTEX_FORMAT
            : "float32x3",
        },
      ],
    },
    {
      arrayStride: packNormalsTangents ? 4 : 16,
      stepMode: "vertex",
      attributes: [
        {
          shaderLocation: 2,
          offset: 0,
          format: packNormalsTangents
            ? SNORM_10_10_10_2_VERTEX_FORMAT
            : "float32x4",
        },
      ],
    },
    {
      arrayStride: 8,
      stepMode: "vertex",
      attributes: [{ shaderLocation: 3, offset: 0, format: "float32x2" }],
    },
    {
      arrayStride: 16,
      stepMode: "vertex",
      attributes: [{ shaderLocation: 4, offset: 0, format: "float32x4" }],
    },
    {
      arrayStride: 16,
      stepMode: "vertex",
      attributes: [{ shaderLocation: 5, offset: 0, format: "uint32x4" }],
    },
    {
      arrayStride: 16,
      stepMode: "vertex",
      attributes: [{ shaderLocation: 6, offset: 0, format: "float32x4" }],
    },
  ];
  if (hasTexCoord1) {
    layout.push({
      arrayStride: 8,
      stepMode: "vertex",
      attributes: [{ shaderLocation: 7, offset: 0, format: "float32x2" }],
    });
  }
  if (hasFeatureId0) {
    layout.push({
      arrayStride: 4,
      stepMode: "vertex",
      attributes: [{ shaderLocation: 8, offset: 0, format: "float32" }],
    });
  }
  if (metadataSlotMode) {
    if (metadataSlotMode === 2) {
      layout.push({
        arrayStride: 64,
        stepMode: "vertex",
        attributes: [
          { shaderLocation: 9, offset: 0, format: "float32x4" },
          { shaderLocation: 10, offset: 16, format: "float32x4" },
          { shaderLocation: 11, offset: 32, format: "float32x4" },
          { shaderLocation: 12, offset: 48, format: "float32x4" },
        ],
      });
    } else {
      layout.push({
        arrayStride: 16,
        stepMode: "vertex",
        attributes: [{ shaderLocation: 9, offset: 0, format: "float32x4" }],
      });
    }
  }
  return layout;
}

export function buildColorPipelineDescriptor(
  shaderModule: GPUShaderModule,
  pipelineLayout: GPUPipelineLayout,
  presentationFormat: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  alphaMode: number,
  doubleSided: boolean,
  forceDepthWrite: boolean,
  hasTexCoord1: boolean,
  hasFeatureId0: boolean,
  sampleCount: number = 1,
  hasMetadata: number | boolean = false,
  topology: ModelTopologyRealization = MODEL_TOPOLOGY_TRIANGLE_LIST,
  device: GPUDevice | null = null,
  allowClipping: boolean = true,
  allowBatchDiscard: boolean = true,
  packNormalsTangentsOverride?: boolean,
  frontFace?: GPUFrontFace,
  stamp3DTileStencil: boolean = false,
): GPURenderPipelineDescriptor {
  const cullMode = doubleSided ? "none" : "back";
  let blend: GPUBlendState | undefined;
  if (alphaMode === ALPHA_BLEND) {
    blend = {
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
  }
  const depthWriteEnabled = forceDepthWrite || alphaMode !== ALPHA_BLEND;
  const variantTag = `${forceDepthWrite ? ",dwForceOn" : ""}${stamp3DTileStencil ? ",st3d" : ""}`;
  const label = `Model PBR [alpha=${alphaMode},ds=${doubleSided}${variantTag}]`;
  const hasStencil = `${depthFormat}`.includes("stencil");
  const stampStencilState: Partial<GPUDepthStencilState> =
    stamp3DTileStencil && hasStencil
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
          stencilReadMask: 0x00,
          stencilWriteMask: 0x80,
        }
      : {};

  return {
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
      entryPoint: "fragmentMain",
      constants: {
        OVR_ALLOW_ALPHA_MASK: alphaMode === ALPHA_MASK ? 1 : 0,
        OVR_ALLOW_CLIPPING: allowClipping ? 1 : 0,
        OVR_ALLOW_BATCH_DISCARD: allowBatchDiscard ? 1 : 0,
        OVR_REVERSE_Z: isDeviceReverseZ(device) ? 1 : 0,
      },
      targets: makeSceneFBTargets(presentationFormat, {
        emitsGBuffer: true,
        blend,
      }),
    },
    primitive: modelPrimitiveState(topology, cullMode, frontFace),
    depthStencil: resolveSceneDepthStencil(device, {
      format: depthFormat,
      depthWriteEnabled,
      depthCompare: "less-equal",
      ...stampStencilState,
    }),
    multisample: sampleCount > 1 ? { count: sampleCount } : undefined,
  };
}

export function createPipeline(
  device: GPUDevice,
  shaderModule: GPUShaderModule,
  pipelineLayout: GPUPipelineLayout,
  presentationFormat: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  alphaMode: number,
  doubleSided: boolean,
  forceDepthWrite: boolean,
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
  return device.createRenderPipeline(
    buildColorPipelineDescriptor(
      shaderModule,
      pipelineLayout,
      presentationFormat,
      depthFormat,
      alphaMode,
      doubleSided,
      forceDepthWrite,
      hasTexCoord1,
      hasFeatureId0,
      sampleCount,
      hasMetadata,
      topology,
      device,
      allowClipping,
      allowBatchDiscard,
      packNormalsTangentsOverride,
      frontFace,
    ),
  );
}

export function createSilhouetteModelPipeline(
  device: GPUDevice,
  shaderModule: GPUShaderModule,
  pipelineLayout: GPUPipelineLayout,
  presentationFormat: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  alphaMode: number,
  doubleSided: boolean,
  hasTexCoord1: boolean,
  hasFeatureId0: boolean,
  sampleCount: number,
  hasMetadata: number | boolean,
  invisible: boolean,
  topology: ModelTopologyRealization = MODEL_TOPOLOGY_TRIANGLE_LIST,
  packNormalsTangentsOverride?: boolean,
  frontFace?: GPUFrontFace,
): GPURenderPipeline {
  const cullMode = doubleSided ? "none" : "back";
  let blend: GPUBlendState | undefined;
  if (alphaMode === ALPHA_BLEND) {
    blend = {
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
  }
  const depthWriteEnabled = alphaMode !== ALPHA_BLEND;
  const stencilWrite: GPUStencilFaceState = {
    compare: "always",
    failOp: "keep",
    depthFailOp: "keep",
    passOp: "replace",
  };
  const targets = makeSceneFBTargets(presentationFormat, {
    emitsGBuffer: true,
    blend,
    writeMask: invisible ? 0 : 0xf,
  });
  return device.createRenderPipeline({
    label: `Model PBR silhouette-model [alpha=${alphaMode},ds=${doubleSided},inv=${invisible === true}]`,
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
      constants: {
        OVR_ALLOW_ALPHA_MASK: alphaMode === ALPHA_MASK ? 1 : 0,
        OVR_ALLOW_CLIPPING: 1,
        OVR_ALLOW_BATCH_DISCARD: 1,
        OVR_REVERSE_Z: isDeviceReverseZ(device) ? 1 : 0,
      },
      targets,
    },
    primitive: modelPrimitiveState(topology, cullMode, frontFace),
    depthStencil: resolveSceneDepthStencil(device, {
      format: depthFormat,
      depthWriteEnabled,
      depthCompare: "less-equal",
      stencilFront: stencilWrite,
      stencilBack: stencilWrite,
    }),
    multisample: sampleCount > 1 ? { count: sampleCount } : undefined,
  });
}

export function createSilhouetteColorPipeline(
  device: GPUDevice,
  shaderModule: GPUShaderModule,
  pipelineLayout: GPUPipelineLayout,
  presentationFormat: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  alphaMode: number,
  hasTexCoord1: boolean,
  hasFeatureId0: boolean,
  sampleCount: number,
  hasMetadata: number | boolean,
  translucent: boolean,
  topology: ModelTopologyRealization = MODEL_TOPOLOGY_TRIANGLE_LIST,
  packNormalsTangentsOverride?: boolean,
  frontFace?: GPUFrontFace,
): GPURenderPipeline {
  const stencilNotEqual: GPUStencilFaceState = {
    compare: "not-equal",
    failOp: "keep",
    depthFailOp: "keep",
    passOp: "keep",
  };
  const targets = makeSceneFBTargets(presentationFormat, {
    emitsGBuffer: true,
    translucent: translucent === true,
  });
  return device.createRenderPipeline({
    label: `Model PBR silhouette-color [alpha=${alphaMode},t=${translucent === true}]`,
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
      constants: {
        OVR_ALLOW_ALPHA_MASK: alphaMode === ALPHA_MASK ? 1 : 0,
        OVR_ALLOW_CLIPPING: 1,
        OVR_ALLOW_BATCH_DISCARD: 1,
        OVR_REVERSE_Z: isDeviceReverseZ(device) ? 1 : 0,
      },
      targets,
    },
    primitive: modelPrimitiveState(topology, "none", frontFace),
    depthStencil: resolveSceneDepthStencil(device, {
      format: depthFormat,
      depthWriteEnabled: translucent !== true,
      depthCompare: "less-equal",
      stencilFront: stencilNotEqual,
      stencilBack: stencilNotEqual,
      stencilReadMask: 0x7f,
      stencilWriteMask: 0,
    }),
    multisample: sampleCount > 1 ? { count: sampleCount } : undefined,
  });
}
