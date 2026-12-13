/// <reference types="@webgpu/types" />
/**
 * Draw initialization, bind-group invalidation, atmosphere uniform packing, and
 * draw-command assembly helpers for {@link WebGPUOceanRenderer}.
 *
 * @private
 */
import Pass from "../Pass.js";
import WebGPUDrawCommand from "./WebGPUDrawCommand.js";
import type { OceanCache, OceanDrawState } from "./WebGPUOceanComputeChain.js";
import type { OceanPrimitiveLike } from "./WebGPUOceanSpdAndMultiRate.js";
import {
  OCEAN_ATMO_BUFFER_OFFSET,
  OCEAN_ATMO_UNIFORM_FLOATS,
  OCEAN_COMBINED_UNIFORM_BYTES,
  packOceanAtmosphereUniforms,
  packOceanCameraUniforms,
  rebuildOceanRenderBindGroup,
  resolveLiveCloudShadowView,
  resolveOceanRefractionDepthView,
  resolveOceanRenderBindGroup,
} from "./WebGPUOceanDrawUniforms.js";
import type { WebGPUContext } from "./WebGPUContext.js";
import { OCEAN_VESSEL_WAKE_BUFFER_BYTES } from "../../Scene/OceanVesselWakePacker.js";

export function initializeOceanDraw(
  context: CesiumGraphicsContext,
  device: GPUDevice,
  cache: OceanCache,
  draw: OceanDrawState,
): void {
  draw.cameraUniformBuffer = device.createBuffer({
    label: "Ocean camera UB",
    size: 256,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  draw.oceanUniformBuffer = device.createBuffer({
    label: "Ocean UB",
    size: OCEAN_COMBINED_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  draw.vesselEmitterBuffer = device.createBuffer({
    label: "Ocean vessel wakes",
    size: OCEAN_VESSEL_WAKE_BUFFER_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  rebuildOceanRenderBindGroup(device, cache, context as WebGPUContext, draw);
}

export function prepareOceanRenderBindGroupAndCamera(
  device: GPUDevice,
  cache: OceanCache,
  wgpuContext: WebGPUContext,
  draw: OceanDrawState,
): void {
  if (
    draw._lastRefractionView !== (wgpuContext._refractionSceneView ?? null) ||
    draw._lastGlobeDepthView !== resolveOceanRefractionDepthView(wgpuContext) ||
    draw._lastCloudShadowView !==
      resolveLiveCloudShadowView(wgpuContext, device, draw) ||
    draw._lastUnderwaterGodRaysView !== (cache.underwaterGodRaysView ?? null) ||
    draw._lastCoastalSweView !== (cache.coastalSweSurfaceView ?? null) ||
    draw._lastWakeFieldView !== (cache.wakeFieldView ?? null)
  ) {
    draw.renderBindGroup = null;
    draw.renderBindGroups = [null, null];
  }
  const activeFoam: 0 | 1 = cache.activeFoamIndex === 1 ? 1 : 0;
  draw.drawFoamIndex = activeFoam;
  draw.renderBindGroup = draw.renderBindGroups[activeFoam];
  if (!draw.renderBindGroup) {
    rebuildOceanRenderBindGroup(device, cache, wgpuContext, draw);
  }
  const us = wgpuContext.uniformState;
  const cd = draw.cameraUniformData;
  packOceanCameraUniforms(us, wgpuContext, cd, cache);
  device.queue.writeBuffer(draw.cameraUniformBuffer!, 0, cd);
}

export function writeOceanAtmoUniformBlock(
  device: GPUDevice,
  cache: OceanCache,
  wgpuContext: WebGPUContext,
  draw: OceanDrawState,
  p: OceanPrimitiveLike,
): void {
  const ad =
    draw.oceanAtmoData ??
    cache.oceanAtmoData ??
    (draw.oceanAtmoData = new Float32Array(OCEAN_ATMO_UNIFORM_FLOATS));
  packOceanAtmosphereUniforms(
    wgpuContext.uniformState,
    wgpuContext,
    p,
    ad,
    device,
    draw,
  );
  device.queue.writeBuffer(
    draw.oceanUniformBuffer!,
    OCEAN_ATMO_BUFFER_OFFSET,
    ad.buffer,
    ad.byteOffset,
    ad.byteLength,
  );
}

export function preparePlanarOceanDrawCommand(
  device: GPUDevice,
  cache: OceanCache,
  wgpuContext: WebGPUContext,
  draw: OceanDrawState,
  activePipeline: GPURenderPipeline,
): WebGPUDrawCommand {
  if (!draw.command) {
    draw.command = new WebGPUDrawCommand({
      pipeline: activePipeline,
      bindGroups: [draw.renderBindGroup!],
      bindGroupResolvers: [
        () => resolveOceanRenderBindGroup(device, cache, wgpuContext, draw),
      ],
      vertexBuffers: [cache.gridVertexBuffer!],
      indexBuffer: cache.gridIndexBuffer!,
      indexFormat: "uint32",
      indexCount: cache.gridIndexCount,
      instanceCount: 1,
      pass: Pass.OPAQUE,
      _isOceanSurface: true,
    });
  }
  const command = draw.command;
  command.pipeline = activePipeline;
  command.bindGroups[0] = draw.renderBindGroup!;
  command.bindGroup = command.bindGroups[0];
  command.bindGroupResolvers = [
    () => resolveOceanRenderBindGroup(device, cache, wgpuContext, draw),
  ];
  command.vertexBuffers = [cache.gridVertexBuffer!];
  command.indexBuffer = cache.gridIndexBuffer!;
  command.indexCount = cache.gridIndexCount;
  command.instanceCount = 1;
  command.boundingVolume = undefined;
  command.cull = false;
  command._isOceanSurface = true;
  return command;
}
