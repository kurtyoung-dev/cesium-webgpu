/// <reference types="@webgpu/types" />
/**
 * Draw initialization, bind-group invalidation, atmosphere uniform packing, and
 * draw-command assembly helpers for {@link WebGPUOceanRenderer}.
 *
 * @private
 */
import Pass from "../Pass.js";
import OceanSurfaceWGSL from "../../Shaders/WebGPU/Ocean/OceanSurface.js";
import WebGPUDrawCommand from "./WebGPUDrawCommand.js";
import { resolveSceneDepthStencil } from "./WebGPUDepthConfig.js";
import { writeOceanCameraUniforms } from "./WebGPUOceanCdlodDirty.js";
import {
  getOceanShaderModuleCache,
  type OceanCache,
  type OceanDrawState,
} from "./WebGPUOceanComputeChain.js";
import {
  CDLOD_GRID_VERTEX_LAYOUT,
  getOceanFragmentConstants,
  reportOceanPipelineFailure,
  resolveOceanSurfaceShaderSource,
  type OceanLogContext,
} from "./WebGPUOceanLifecycle.js";
import type { OceanPrimitiveLike } from "./WebGPUOceanSpdAndMultiRate.js";
import { makeSceneFBTargets } from "./WebGPUSceneFBTargetHelpers.js";
import {
  ShaderDefine,
  ShaderDefineExt,
  ShaderSourceId,
} from "./WebGPUShaderDefines.js";
import type {
  WebGPURenderPipelineCache,
  WebGPURenderPipelineDescriptor,
} from "./WebGPURenderPipelineCache.js";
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
import { resolveLiveToroidalClipmapView } from "./WebGPUOceanToroidalClipmap.js";
import { resolveOceanReflectionProbeBinding } from "./WebGPUOceanReflectionProbe.js";
import type { WebGPUContext } from "./WebGPUContext.js";
import { OCEAN_VESSEL_WAKE_BUFFER_BYTES } from "../../Scene/OceanVesselWakePacker.js";

export const OCEAN_GRID_VERTEX_LAYOUT: GPUVertexBufferLayout[] = [
  {
    arrayStride: 8,
    stepMode: "vertex",
    attributes: [{ shaderLocation: 0, offset: 0, format: "float32x2" }],
  },
];

export function requestOceanComputePipelines(
  device: GPUDevice,
  descs: GPUComputePipelineDescriptor[],
  cache: OceanCache,
  context: OceanLogContext,
): void {
  const assign = (pipelines: GPUComputePipeline[]): void => {
    cache.initPipeline = pipelines[0];
    cache.twiddlePipeline = pipelines[1];
    cache.evolvePipeline = pipelines[2];
    cache.ifftHPipeline = pipelines[3];
    cache.ifftVPipeline = pipelines[4];
    cache.mergePipeline = pipelines[5];
    cache.stockhamHPipeline = pipelines[6];
    cache.stockhamVPipeline = pipelines[7];
    cache.foamAdvectPipeline = pipelines[8] ?? null;
    cache.spdMipPipeline = pipelines[9] ?? null;
    cache.computePipelinesReady = true;
  };
  if (typeof device.createComputePipelineAsync === "function") {
    cache.computePipelinesReady = false;
    const generation = cache.computeGeneration;
    Promise.all(descs.map((d) => device.createComputePipelineAsync(d)))
      .then((pipelines) => {
        if (cache.computeGeneration !== generation) {
          return;
        }
        assign(pipelines);
        cache.paramsDirty = true;
      })
      .catch((error: unknown) => {
        if (cache.computeGeneration !== generation) {
          return;
        }
        cache.computePipelinesFailed = true;
        reportOceanPipelineFailure(context, "Ocean compute", error);
      });
  } else {
    assign(descs.map((d) => device.createComputePipeline(d)));
  }
}

export function buildOceanSurfacePipelineDescriptor(
  device: GPUDevice,
  pipelineLayout: GPUPipelineLayout,
  sceneFormat: GPUTextureFormat,
  sampleCount: number,
  logDepthActive: boolean,
  mrtActive: boolean,
  useShaderF16 = false,
  wholeEarthCdlod = false,
): {
  renderModule: GPUShaderModule;
  renderPipelineDescriptor: WebGPURenderPipelineDescriptor;
} {
  const renderModule = getOceanShaderModuleCache(device).getOrCreate(
    ShaderSourceId.OCEAN_SURFACE,
    resolveOceanSurfaceShaderSource(OceanSurfaceWGSL, useShaderF16),
    logDepthActive ? ShaderDefine.LOG_DEPTH : 0,
    wholeEarthCdlod ? "Ocean CDLOD surface" : "Ocean surface",
    useShaderF16 ? 1 : 0,
    0,
    wholeEarthCdlod ? ShaderDefineExt.OCEAN_ELLIPSOIDAL_CDLOD : 0,
  );
  const baseDs: GPUDepthStencilState = {
    format: "depth24plus-stencil8",
    depthWriteEnabled: true,
    depthCompare: "less-equal",
  };
  const resolvedDs = resolveSceneDepthStencil(device, baseDs);
  const prefix = wholeEarthCdlod ? "Ocean CDLOD pipeline" : "Ocean pipeline";
  const renderPipelineDescriptor: WebGPURenderPipelineDescriptor = {
    name: `${prefix} [${sceneFormat}/ms=${sampleCount}/mrt=${mrtActive ? 1 : 0}/ld=${logDepthActive ? 1 : 0}${useShaderF16 ? "/f16=1" : ""}]`,
    layout: pipelineLayout,
    vertex: {
      module: renderModule,
      entryPoint: "vertexMain",
      buffers: wholeEarthCdlod
        ? CDLOD_GRID_VERTEX_LAYOUT
        : OCEAN_GRID_VERTEX_LAYOUT,
    },
    fragment: {
      module: renderModule,
      entryPoint: mrtActive ? "fragmentMainMrt" : "fragmentMain",
      ...(getOceanFragmentConstants(device, logDepthActive)
        ? { constants: getOceanFragmentConstants(device, logDepthActive) }
        : {}),
      targets: makeSceneFBTargets(sceneFormat, {
        translucent: true,
        emitsGBuffer: mrtActive,
      }),
    },
    primitive: { topology: "triangle-list", cullMode: "none" },
    depthStencil:
      resolvedDs && typeof resolvedDs.format === "string" ? resolvedDs : baseDs,
    multisample: sampleCount > 1 ? { count: sampleCount } : undefined,
  };
  return { renderModule, renderPipelineDescriptor };
}

export function tryResolveOceanRenderPipeline(
  device: GPUDevice,
  pipelineCache: WebGPURenderPipelineCache | null | undefined,
  cache: OceanDrawState,
  context: OceanLogContext,
): boolean {
  if (cache.renderPipeline) {
    return true;
  }
  if (cache.renderPipelineFailed) {
    return false;
  }
  const desc = cache.renderPipelineDescriptor;
  if (!desc) {
    return false;
  }
  const generation = cache.renderPipelineGeneration;
  const resolved = (p: GPURenderPipeline): void => {
    if (cache.renderPipelineGeneration !== generation) {
      return;
    }
    cache.renderPipeline = p;
    cache.renderPipelineRequestPending = false;
  };
  const failed = (error: unknown): void => {
    if (cache.renderPipelineGeneration !== generation) {
      return;
    }
    cache.renderPipelineRequestPending = false;
    cache.renderPipelineFailed = true;
    reportOceanPipelineFailure(context, desc.name ?? "Ocean render", error);
  };
  if (pipelineCache) {
    if (cache.renderPipelineRequestPending) {
      return false;
    }
    const sync = pipelineCache.getPipelineSync(desc);
    if (sync) {
      cache.renderPipeline = sync;
      cache.renderPipelineRequestPending = false;
      return true;
    }
    cache.renderPipelineRequestPending = true;
    pipelineCache.getPipeline(desc).then(resolved).catch(failed);
    return false;
  }
  const gpuDesc: GPURenderPipelineDescriptor = {
    label: desc.name,
    layout: desc.layout ?? "auto",
    vertex: desc.vertex,
    fragment: desc.fragment,
    primitive: desc.primitive,
    depthStencil: desc.depthStencil,
    multisample: desc.multisample,
  };
  if (typeof device.createRenderPipelineAsync === "function") {
    if (!cache.renderPipelineRequestPending) {
      cache.renderPipelineRequestPending = true;
      device.createRenderPipelineAsync(gpuDesc).then(resolved).catch(failed);
    }
    return false;
  }
  cache.renderPipeline = device.createRenderPipeline(gpuDesc);
  return true;
}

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
    draw._lastWakeFieldView !== (cache.wakeFieldView ?? null) ||
    draw._lastToroidalClipmapView !==
      resolveLiveToroidalClipmapView(wgpuContext) ||
    draw._lastSkyCloudProbeView !==
      resolveOceanReflectionProbeBinding(device).probeView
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
  // This block carries the projection the uniform state holds before the
  // frame's frusta run; the farthest frustum's draw repacks it with its own.
  writeOceanCameraUniforms(device, draw, cd);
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
