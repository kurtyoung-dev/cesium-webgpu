/// <reference types="@webgpu/types" />
/**
 * WebGPU 3D Eulerian incompressible smoke/thermal plume compute simulator
 * (MacCormack advection + curl vorticity confinement + Red-Black SOR pressure
 * projection) and RTE volumetric self-shadowed raymarch renderer for
 * `VolumetricPlumePrimitive`.
 *
 * @module WebGPUVolumetricPlumeRenderer
 */

import { Cartesian3, defined, Matrix4 } from "@cesium/core";
import Pass from "../Pass.js";
import { resolveSceneDepthStencil } from "./WebGPUDepthConfig.js";
import { isDeviceReverseZ } from "./WebGPUDeviceInvalidationBus.js";
import WebGPUDrawCommand from "./WebGPUDrawCommand.js";
import { getAvailableFrameCommandEncoder } from "./WebGPUFrameCommandEncoder.js";
import { isWebGPULogDepthActive } from "./WebGPULogDepth.js";
import {
  isSceneFBMrtMode,
  makeSceneFBTargets,
} from "./WebGPUSceneFBTargetHelpers.js";
import {
  PLUME_STAGE_COUNT,
  PLUME_UNIT_CUBE_INDICES,
  buildPlumeGpuState,
  destroyPlumeGpuState,
  type PlumeGpuState,
} from "./WebGPUVolumetricPlumeSimPipelines.js";
import type { WebGPUContext } from "./WebGPUContext.js";

export interface VolumetricPlumePrimitiveLike {
  modelMatrix: Matrix4;
  boundingSphere?: unknown;
  halfExtents: Cartesian3;
  gridDimensions: readonly [number, number, number];
  buoyancy: number;
  dissipation: number;
  windVelocity: Cartesian3;
  vorticityStrength: number;
  emissionRate: number;
  opticalDensity: number;
  heatEmissionScale: number;
  albedoColor: { red: number; green: number; blue: number };
  opacity: number;
  asymmetryG: number;
  sourceNormalized: Cartesian3;
  sourceRadiusNormalized: number;
  _elapsedSeconds: number;
  _lastDtSeconds: number;
  _webgpuState?: PlumeGpuState;
}

const scratchRteModel = new Matrix4();
const scratchMvpRte = new Matrix4();
const scratchInvModel = new Matrix4();
const scratchCamLocal = new Cartesian3();
const scratchSunLocal = new Cartesian3();
const scratchColumnMajor = new Float32Array(16);

function createOrResizeState(
  device: GPUDevice,
  primitive: VolumetricPlumePrimitiveLike,
): PlumeGpuState {
  const existing = primitive._webgpuState;
  const dims = primitive.gridDimensions;
  if (
    existing &&
    existing.device === device &&
    existing.dims[0] === dims[0] &&
    existing.dims[1] === dims[1] &&
    existing.dims[2] === dims[2]
  ) {
    return existing;
  }
  if (existing) {
    destroyWebGPUVolumetricPlumeResources(primitive);
  }
  const state = buildPlumeGpuState(device, dims);
  primitive._webgpuState = state;
  return state;
}

function getOrCreateRenderPipeline(
  device: GPUDevice,
  state: PlumeGpuState,
  colorFormat: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  sampleCount: number,
  cameraInsideBox = true,
): GPURenderPipeline {
  const depthStencil = resolveSceneDepthStencil(device, {
    format: depthFormat,
    depthWriteEnabled: false,
    depthCompare: cameraInsideBox ? "always" : "less-equal",
  });
  const reverseZFlag = isDeviceReverseZ(device) ? 1 : 0;
  const mrtFlag = isSceneFBMrtMode() ? 1 : 0;
  const insideFlag = cameraInsideBox ? 1 : 0;
  const key = `${colorFormat}:${depthStencil.format}:${reverseZFlag}:${sampleCount}:${mrtFlag}:${insideFlag}`;
  const existing = state.renderPipelines.get(key);
  if (existing) {
    return existing;
  }

  const pipeline = device.createRenderPipeline({
    label: `VolumetricPlume Raymarch [${key}]`,
    layout: device.createPipelineLayout({
      bindGroupLayouts: [state.renderBGL],
    }),
    vertex: {
      module: state.renderModule,
      entryPoint: "vertexMain",
      constants: { OVR_REVERSE_Z: reverseZFlag },
      buffers: [
        {
          arrayStride: 12,
          stepMode: "vertex",
          attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }],
        },
      ],
    },
    fragment: {
      module: state.renderModule,
      entryPoint: "fragmentMain",
      constants: { OVR_REVERSE_Z: reverseZFlag },
      targets: makeSceneFBTargets(colorFormat, {
        translucent: true,
        blend: {
          color: {
            srcFactor: "one",
            dstFactor: "one-minus-src-alpha",
            operation: "add",
          },
          alpha: {
            srcFactor: "one",
            dstFactor: "one-minus-src-alpha",
            operation: "add",
          },
        },
      }),
    },
    primitive: {
      topology: "triangle-list",
      cullMode: cameraInsideBox ? "front" : "back",
    },
    depthStencil,
    multisample: { count: sampleCount },
  });
  state.renderPipelines.set(key, pipeline);
  return pipeline;
}

/**
 * Pre-warms VolumetricPlume raymarch render pipeline asynchronously via
 * `createRenderPipelineAsync` when available on `device`.
 */
export function warmPlumeRenderPipelineAsync(
  device: GPUDevice,
  state: PlumeGpuState,
  colorFormat: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  sampleCount: number,
  cameraInsideBox = false,
): Promise<GPURenderPipeline | null> {
  if (typeof device.createRenderPipelineAsync !== "function") {
    return Promise.resolve(null);
  }
  const depthStencil = resolveSceneDepthStencil(device, {
    format: depthFormat,
    depthWriteEnabled: false,
    depthCompare: cameraInsideBox ? "always" : "less-equal",
  });
  const reverseZFlag = isDeviceReverseZ(device) ? 1 : 0;
  const mrtFlag = isSceneFBMrtMode() ? 1 : 0;
  const insideFlag = cameraInsideBox ? 1 : 0;
  const key = `${colorFormat}:${depthStencil.format}:${reverseZFlag}:${sampleCount}:${mrtFlag}:${insideFlag}`;
  const existing = state.renderPipelines.get(key);
  if (existing) {
    return Promise.resolve(existing);
  }
  return device
    .createRenderPipelineAsync({
      label: `VolumetricPlume Raymarch [${key}]`,
      layout: device.createPipelineLayout({
        bindGroupLayouts: [state.renderBGL],
      }),
      vertex: {
        module: state.renderModule,
        entryPoint: "vertexMain",
        constants: { OVR_REVERSE_Z: reverseZFlag },
        buffers: [
          {
            arrayStride: 12,
            stepMode: "vertex",
            attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }],
          },
        ],
      },
      fragment: {
        module: state.renderModule,
        entryPoint: "fragmentMain",
        constants: { OVR_REVERSE_Z: reverseZFlag },
        targets: makeSceneFBTargets(colorFormat, {
          translucent: true,
          blend: {
            color: {
              srcFactor: "one",
              dstFactor: "one-minus-src-alpha",
              operation: "add",
            },
            alpha: {
              srcFactor: "one",
              dstFactor: "one-minus-src-alpha",
              operation: "add",
            },
          },
        }),
      },
      primitive: {
        topology: "triangle-list",
        cullMode: cameraInsideBox ? "front" : "back",
      },
      depthStencil,
      multisample: { count: sampleCount },
    })
    .then((p) => {
      if (!state.renderPipelines.has(key)) {
        state.renderPipelines.set(key, p);
      }
      return state.renderPipelines.get(key) ?? p;
    })
    .catch((): GPURenderPipeline | null => null);
}

/**
 * Advances the 3D incompressible MacCormack + Red-Black SOR plume simulation
 * compute pass and queues the `Pass.TRANSLUCENT` WebGPU RTE raymarch draw command.
 * @private
 */
export function updateWebGPUVolumetricPlume(
  primitive: VolumetricPlumePrimitiveLike,
  frameState: {
    context: WebGPUContext & {
      readonly scenePipelineFormat?: GPUTextureFormat;
      readonly depthFormat?: GPUTextureFormat;
      _scenePipelineFormat?: GPUTextureFormat;
      _msaaSamples?: number;
      uniformState: { viewProjection: Matrix4; sunDirectionWC?: Cartesian3 };
    };
    camera: {
      positionWC: Cartesian3;
      frustum?: { near?: number; far?: number };
    };
    commandList: unknown[];
    useLogDepth?: boolean;
  },
): void {
  const context = frameState.context;
  const device = context.device;
  if (!device) {
    return;
  }

  const state = createOrResizeState(device, primitive);
  const dt = Math.max(0.0, Math.min(0.05, primitive._lastDtSeconds || 0.016));
  const dims = state.dims;

  const cu = state.stageScratch;
  cu[0] = dt;
  cu[1] = primitive._elapsedSeconds;
  cu[2] = primitive.buoyancy;
  cu[3] = primitive.dissipation;
  cu[4] = primitive.sourceNormalized.x;
  cu[5] = primitive.sourceNormalized.y;
  cu[6] = primitive.sourceNormalized.z;
  cu[7] = primitive.sourceRadiusNormalized;
  cu[8] = primitive.windVelocity.x;
  cu[9] = primitive.windVelocity.y;
  cu[10] = primitive.windVelocity.z;
  cu[11] = primitive.vorticityStrength;
  cu[12] = dims[0];
  cu[13] = dims[1];
  cu[14] = dims[2];
  cu[15] = primitive.emissionRate;
  cu[17] = 1.65;
  cu[18] = 0.0;
  cu[19] = 0.0;

  for (let s = 0; s < PLUME_STAGE_COUNT; s++) {
    cu[16] = s >= 3 && s <= 8 ? (s - 3) & 1 : 0;
    device.queue.writeBuffer(
      state.stageUBOs[s],
      0,
      cu as Float32Array<ArrayBuffer>,
    );
  }

  const gx = Math.ceil(dims[0] / 4);
  const gy = Math.ceil(dims[1] / 4);
  const gz = Math.ceil(dims[2] / 4);
  const frameEncoder = getAvailableFrameCommandEncoder(context);
  const encoder =
    frameEncoder ??
    device.createCommandEncoder({
      label: "VolumetricPlume Compute",
    });
  const pass = encoder.beginComputePass({ label: "PlumeFluidSim" });
  const stageBGs = state.stepBindGroups[state.pingIndex];
  const stagePipelines = [
    state.advectFwdPipeline,
    state.advectMcPipeline,
    state.vorticityDivPipeline,
    state.pressureSorPipeline,
    state.pressureSorPipeline,
    state.pressureSorPipeline,
    state.pressureSorPipeline,
    state.pressureSorPipeline,
    state.pressureSorPipeline,
    state.projectVelPipeline,
  ];
  for (let s = 0; s < PLUME_STAGE_COUNT; s++) {
    pass.setPipeline(stagePipelines[s]);
    pass.setBindGroup(0, stageBGs[s]);
    pass.dispatchWorkgroups(gx, gy, gz);
  }
  pass.end();
  if (!frameEncoder) {
    device.queue.submit([encoder.finish()]);
  }
  state.pingIndex = state.pingIndex === 0 ? 1 : 0;
  state.computeDispatches += PLUME_STAGE_COUNT;

  const camPos = frameState.camera.positionWC;
  Matrix4.clone(primitive.modelMatrix, scratchRteModel);
  scratchRteModel[12] -= camPos.x;
  scratchRteModel[13] -= camPos.y;
  scratchRteModel[14] -= camPos.z;
  Matrix4.multiply(
    context.uniformState.viewProjection,
    scratchRteModel,
    scratchMvpRte,
  );
  Matrix4.toArray(scratchMvpRte, scratchColumnMajor);

  Matrix4.inverseTransformation(primitive.modelMatrix, scratchInvModel);
  Matrix4.multiplyByPoint(scratchInvModel, camPos, scratchCamLocal);
  const sunWC = context.uniformState.sunDirectionWC;
  if (sunWC) {
    Matrix4.multiplyByPointAsVector(scratchInvModel, sunWC, scratchSunLocal);
    if (Cartesian3.magnitudeSquared(scratchSunLocal) > 1e-12) {
      Cartesian3.normalize(scratchSunLocal, scratchSunLocal);
    } else {
      Cartesian3.fromElements(0.35, 0.35, 0.87, scratchSunLocal);
    }
  } else {
    Cartesian3.fromElements(0.35, 0.35, 0.87, scratchSunLocal);
  }

  const half = primitive.halfExtents;
  const invX = 1.0 / Math.max(1.0, half.x * 2.0);
  const invY = 1.0 / Math.max(1.0, half.y * 2.0);
  const invZ = 1.0 / Math.max(1.0, half.z * 2.0);

  const ru = state.renderData;
  ru.set(scratchColumnMajor, 0);
  ru[16] = scratchCamLocal.x * invX + 0.5;
  ru[17] = scratchCamLocal.y * invY + 0.5;
  ru[18] = scratchCamLocal.z * invZ + 0.5;
  ru[19] = primitive.opticalDensity;
  ru[20] = half.x;
  ru[21] = half.y;
  ru[22] = half.z;
  ru[23] = primitive._elapsedSeconds;
  ru[24] = scratchSunLocal.x;
  ru[25] = scratchSunLocal.y;
  ru[26] = scratchSunLocal.z;
  ru[27] = primitive.asymmetryG;
  ru[28] = primitive.albedoColor.red;
  ru[29] = primitive.albedoColor.green;
  ru[30] = primitive.albedoColor.blue;
  ru[31] = primitive.opacity;

  const logActive =
    !isDeviceReverseZ(device) &&
    isWebGPULogDepthActive(context, frameState as { useLogDepth?: boolean });
  const nearP = Math.max(1e-3, frameState.camera.frustum?.near ?? 0.1);
  const farP = Math.max(nearP + 1, frameState.camera.frustum?.far ?? 1e8);
  const logFactor = logActive
    ? 1.0 / Math.log2(Math.max(2.0, farP - nearP + 1.0))
    : 0.0;
  ru[32] = primitive.heatEmissionScale;
  ru[33] = nearP;
  ru[34] = farP;
  ru[35] = logFactor;
  ru[36] = 0;
  ru[37] = 0;
  ru[38] = 0;
  ru[39] = 0;
  device.queue.writeBuffer(state.renderUBO, 0, ru as Float32Array<ArrayBuffer>);

  const colorFormat =
    context.scenePipelineFormat ??
    context._scenePipelineFormat ??
    "rgba16float";
  const depthFormat = context.depthFormat ?? "depth24plus-stencil8";
  const sampleCount = context._msaaSamples ?? 1;
  const cameraInsideBox =
    Math.abs(ru[16] - 0.5) <= 0.52 &&
    Math.abs(ru[17] - 0.5) <= 0.52 &&
    Math.abs(ru[18] - 0.5) <= 0.52;
  const pipeline = getOrCreateRenderPipeline(
    device,
    state,
    colorFormat,
    depthFormat,
    sampleCount,
    cameraInsideBox,
  );

  frameState.commandList.push(
    new WebGPUDrawCommand({
      pipeline,
      bindGroups: [state.renderBindGroups[state.pingIndex]],
      vertexBuffers: [state.vertexBuffer],
      indexBuffer: state.indexBuffer,
      indexFormat: "uint16",
      indexCount: PLUME_UNIT_CUBE_INDICES.length,
      pass: Pass.TRANSLUCENT,
      cull: defined(primitive.boundingSphere),
      boundingVolume: primitive.boundingSphere as never,
      modelMatrix: primitive.modelMatrix,
      owner: primitive as never,
    }),
  );
  state.drawCalls++;
}

/**
 * Releases all WebGPU resources owned by a `VolumetricPlumePrimitive`.
 * @private
 */
export function destroyWebGPUVolumetricPlumeResources(
  primitive: VolumetricPlumePrimitiveLike,
): void {
  const s = primitive._webgpuState;
  if (!s) {
    return;
  }
  destroyPlumeGpuState(s);
  primitive._webgpuState = undefined;
}

/**
 * Returns WebGPU diagnostics for `VolumetricPlumePrimitive`.
 * @private
 */
export function getWebGPUVolumetricPlumeStatistics(
  primitive: VolumetricPlumePrimitiveLike,
): {
  backend: "webgpu";
  computeDispatches: number;
  drawCalls: number;
  gridDimensions: readonly [number, number, number];
} {
  const s = primitive._webgpuState;
  return {
    backend: "webgpu",
    computeDispatches: s ? s.computeDispatches : 0,
    drawCalls: s ? s.drawCalls : 0,
    gridDimensions: primitive.gridDimensions,
  };
}
