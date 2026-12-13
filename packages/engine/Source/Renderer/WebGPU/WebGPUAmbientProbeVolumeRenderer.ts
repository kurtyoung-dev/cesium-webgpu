/// <reference types="@webgpu/types" />
/**
 * WebGPU instantaneous dynamic 9-coefficient SH-L2 ambient probe clipmap
 * compute relighting and RTE bounding volume renderer for `AmbientProbeVolume`.
 *
 * @module WebGPUAmbientProbeVolumeRenderer
 */

import { Cartesian3, defined, Matrix4 } from "@cesium/core";
import Pass from "../Pass.js";
import {
  PROBE_UNIT_CUBE_INDICES,
  buildProbeShGpuState,
  destroyProbeShGpuState,
  type ProbeGpuState,
} from "./WebGPUAmbientProbeShResources.js";
import { resolveSceneDepthStencil } from "./WebGPUDepthConfig.js";
import { isDeviceReverseZ } from "./WebGPUDeviceInvalidationBus.js";
import WebGPUDrawCommand from "./WebGPUDrawCommand.js";
import { getAvailableFrameCommandEncoder } from "./WebGPUFrameCommandEncoder.js";
import { isWebGPULogDepthActive } from "./WebGPULogDepth.js";
import {
  isSceneFBMrtMode,
  makeSceneFBTargets,
} from "./WebGPUSceneFBTargetHelpers.js";
import type { WebGPUContext } from "./WebGPUContext.js";

export interface AmbientProbeVolumeLike {
  modelMatrix: Matrix4;
  boundingSphere?: unknown;
  halfExtents: Cartesian3;
  gridSize: number;
  intensity: number;
  skyWeight: number;
  temporalHysteresis: number;
  occlusionScale: number;
  skyZenithColor: { red: number; green: number; blue: number };
  skyHorizonColor: { red: number; green: number; blue: number };
  groundAlbedo: { red: number; green: number; blue: number };
  computeSunElevationSin: (frameState: unknown) => number;
  _webgpuState?: ProbeGpuState;
}

const scratchRteModel = new Matrix4();
const scratchMvpRte = new Matrix4();
const scratchInvModel = new Matrix4();
const scratchCamLocal = new Cartesian3();
const scratchSunLocal = new Cartesian3();
const scratchColumnMajor = new Float32Array(16);

function createOrResizeState(
  device: GPUDevice,
  volume: AmbientProbeVolumeLike,
): ProbeGpuState {
  const gridSize = Math.max(4, Math.min(32, Math.round(volume.gridSize)));
  const existing = volume._webgpuState;
  if (
    existing &&
    existing.device === device &&
    existing.gridSize === gridSize
  ) {
    return existing;
  }
  if (existing) {
    destroyWebGPUAmbientProbeVolumeResources(volume);
  }
  const state = buildProbeShGpuState(device, gridSize);
  volume._webgpuState = state;
  return state;
}

function getOrCreateApplyPipeline(
  device: GPUDevice,
  state: ProbeGpuState,
  colorFormat: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  sampleCount: number,
): GPURenderPipeline {
  const depthStencil = resolveSceneDepthStencil(device, {
    format: depthFormat,
    depthWriteEnabled: false,
    depthCompare: "less-equal",
  });
  const reverseZFlag = isDeviceReverseZ(device) ? 1 : 0;
  const mrtFlag = isSceneFBMrtMode() ? 1 : 0;
  const key = `${colorFormat}:${depthStencil.format}:${reverseZFlag}:${sampleCount}:${mrtFlag}`;
  const existing = state.applyPipelines.get(key);
  if (existing) {
    return existing;
  }
  const pipeline = device.createRenderPipeline({
    label: `AmbientProbe Apply [${key}]`,
    layout: device.createPipelineLayout({ bindGroupLayouts: [state.applyBGL] }),
    vertex: {
      module: state.applyModule,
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
      module: state.applyModule,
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
    primitive: { topology: "triangle-list", cullMode: "none" },
    depthStencil,
    multisample: { count: sampleCount },
  });
  state.applyPipelines.set(key, pipeline);
  return pipeline;
}

/**
 * Pre-warms AmbientProbeVolume apply render pipeline asynchronously via
 * `createRenderPipelineAsync` when supported by `device`.
 */
export function warmAmbientProbeApplyPipelineAsync(
  device: GPUDevice,
  state: ProbeGpuState,
  colorFormat: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  sampleCount: number,
): Promise<GPURenderPipeline | null> {
  if (typeof device.createRenderPipelineAsync !== "function") {
    return Promise.resolve(null);
  }
  const depthStencil = resolveSceneDepthStencil(device, {
    format: depthFormat,
    depthWriteEnabled: false,
    depthCompare: "less-equal",
  });
  const reverseZFlag = isDeviceReverseZ(device) ? 1 : 0;
  const mrtFlag = isSceneFBMrtMode() ? 1 : 0;
  const key = `${colorFormat}:${depthStencil.format}:${reverseZFlag}:${sampleCount}:${mrtFlag}`;
  const existing = state.applyPipelines.get(key);
  if (existing) {
    return Promise.resolve(existing);
  }
  return device
    .createRenderPipelineAsync({
      label: `AmbientProbe Apply [${key}]`,
      layout: device.createPipelineLayout({
        bindGroupLayouts: [state.applyBGL],
      }),
      vertex: {
        module: state.applyModule,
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
        module: state.applyModule,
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
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil,
      multisample: { count: sampleCount },
    })
    .then((p) => {
      if (!state.applyPipelines.has(key)) {
        state.applyPipelines.set(key, p);
      }
      return state.applyPipelines.get(key) ?? p;
    })
    .catch((): GPURenderPipeline | null => null);
}

/**
 * Dispatches instantaneous 9-coeff SH-L2 relighting compute passes and queues
 * an RTE `Pass.TRANSLUCENT` draw command for `AmbientProbeVolume`.
 * @private
 */
export function updateWebGPUAmbientProbeVolume(
  volume: AmbientProbeVolumeLike,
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

  const state = createOrResizeState(device, volume);
  Matrix4.inverseTransformation(volume.modelMatrix, scratchInvModel);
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
  const sunElev = volume.computeSunElevationSin(frameState);

  const ru = state.relightData;
  ru[0] = scratchSunLocal.x;
  ru[1] = scratchSunLocal.y;
  ru[2] = scratchSunLocal.z;
  ru[3] = 1.0;
  ru[4] = 1.0;
  ru[5] = 0.93;
  ru[6] = 0.82;
  ru[7] = sunElev;
  ru[8] = volume.skyZenithColor.red;
  ru[9] = volume.skyZenithColor.green;
  ru[10] = volume.skyZenithColor.blue;
  ru[11] = volume.temporalHysteresis;
  ru[12] = volume.skyHorizonColor.red;
  ru[13] = volume.skyHorizonColor.green;
  ru[14] = volume.skyHorizonColor.blue;
  ru[15] = state.gridSize;
  ru[16] = volume.groundAlbedo.red;
  ru[17] = volume.groundAlbedo.green;
  ru[18] = volume.groundAlbedo.blue;
  ru[19] = volume.occlusionScale;
  device.queue.writeBuffer(
    state.relightUBO,
    0,
    ru as Float32Array<ArrayBuffer>,
  );

  const wgXY = Math.ceil(state.gridSize / 4);
  const wgZ = Math.ceil(state.halfZ / 4);
  const frameEncoder = getAvailableFrameCommandEncoder(context);
  const encoder =
    frameEncoder ??
    device.createCommandEncoder({
      label: "AmbientProbe Relight Compute",
    });
  const pass = encoder.beginComputePass({ label: "AmbientProbeRelightSHL2" });
  if (
    state.tier2SinglePassActive &&
    state.tier2Pipeline &&
    state.tier2BindGroups
  ) {
    pass.setPipeline(state.tier2Pipeline);
    pass.setBindGroup(0, state.tier2BindGroups[state.pingIndex]);
    pass.dispatchWorkgroups(wgXY, wgXY, wgZ);
    state.computeDispatches += 1;
  } else {
    pass.setPipeline(state.l0l1Pipeline);
    pass.setBindGroup(0, state.l0l1BindGroups[state.pingIndex]);
    pass.dispatchWorkgroups(wgXY, wgXY, wgZ);
    pass.setPipeline(state.l2Pipeline);
    pass.setBindGroup(0, state.l2BindGroups[state.pingIndex]);
    pass.dispatchWorkgroups(wgXY, wgXY, wgZ);
    state.computeDispatches += 2;
  }
  pass.end();
  if (!frameEncoder) {
    device.queue.submit([encoder.finish()]);
  }
  state.pingIndex = state.pingIndex === 0 ? 1 : 0;

  const camPos = frameState.camera.positionWC;
  Matrix4.clone(volume.modelMatrix, scratchRteModel);
  scratchRteModel[12] -= camPos.x;
  scratchRteModel[13] -= camPos.y;
  scratchRteModel[14] -= camPos.z;
  Matrix4.multiply(
    context.uniformState.viewProjection,
    scratchRteModel,
    scratchMvpRte,
  );
  Matrix4.toArray(scratchMvpRte, scratchColumnMajor);
  Matrix4.multiplyByPoint(scratchInvModel, camPos, scratchCamLocal);
  const half = volume.halfExtents;
  const invX = 1.0 / Math.max(1.0, half.x * 2.0);
  const invY = 1.0 / Math.max(1.0, half.y * 2.0);
  const invZ = 1.0 / Math.max(1.0, half.z * 2.0);

  const au = state.applyData;
  au.set(scratchColumnMajor, 0);
  au[16] = half.x;
  au[17] = half.y;
  au[18] = half.z;
  au[19] = volume.intensity;

  const logActive = isWebGPULogDepthActive(
    context,
    frameState as { useLogDepth?: boolean },
  );
  const nearP = Math.max(1e-3, frameState.camera.frustum?.near ?? 0.1);
  const farP = Math.max(nearP + 1, frameState.camera.frustum?.far ?? 1e8);
  const logFactor = logActive
    ? 1.0 / Math.log2(Math.max(2.0, farP - nearP + 1.0))
    : 0.0;
  au[20] = volume.skyWeight;
  au[21] = nearP;
  au[22] = farP;
  au[23] = logFactor;
  au[24] = scratchCamLocal.x * invX + 0.5;
  au[25] = scratchCamLocal.y * invY + 0.5;
  au[26] = scratchCamLocal.z * invZ + 0.5;
  au[27] = 0;
  au[28] = scratchSunLocal.x;
  au[29] = scratchSunLocal.y;
  au[30] = scratchSunLocal.z;
  au[31] = sunElev;
  device.queue.writeBuffer(state.applyUBO, 0, au as Float32Array<ArrayBuffer>);

  const colorFormat =
    context.scenePipelineFormat ??
    context._scenePipelineFormat ??
    "rgba16float";
  const depthFormat = context.depthFormat ?? "depth24plus-stencil8";
  const sampleCount = context._msaaSamples ?? 1;
  const pipeline = getOrCreateApplyPipeline(
    device,
    state,
    colorFormat,
    depthFormat,
    sampleCount,
  );

  frameState.commandList.push(
    new WebGPUDrawCommand({
      pipeline,
      bindGroups: [state.applyBindGroups[state.pingIndex]],
      vertexBuffers: [state.vertexBuffer],
      indexBuffer: state.indexBuffer,
      indexFormat: "uint16",
      indexCount: PROBE_UNIT_CUBE_INDICES.length,
      pass: Pass.TRANSLUCENT,
      cull: defined(volume.boundingSphere),
      boundingVolume: volume.boundingSphere as never,
      modelMatrix: volume.modelMatrix,
      owner: volume as never,
    }),
  );
  state.drawCalls++;
}

/**
 * Releases all WebGPU resources owned by an `AmbientProbeVolume`.
 * @private
 */
export function destroyWebGPUAmbientProbeVolumeResources(
  volume: AmbientProbeVolumeLike,
): void {
  const s = volume._webgpuState;
  if (!s) {
    return;
  }
  destroyProbeShGpuState(s);
  volume._webgpuState = undefined;
}

/**
 * Returns WebGPU diagnostics for `AmbientProbeVolume`.
 * @private
 */
export function getWebGPUAmbientProbeVolumeStatistics(
  volume: AmbientProbeVolumeLike,
): {
  backend: "webgpu";
  computeDispatches: number;
  drawCalls: number;
  gridSize: number;
} {
  const s = volume._webgpuState;
  return {
    backend: "webgpu",
    computeDispatches: s ? s.computeDispatches : 0,
    drawCalls: s ? s.drawCalls : 0,
    gridSize: volume.gridSize,
  };
}
