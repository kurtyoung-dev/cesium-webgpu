/// <reference types="@webgpu/types" />
/**
 * WebGPU whole-Earth ellipsoidal CDLOD ocean GPU resource manager, bind-group
 * layout, shader variant (`ShaderDefineExt.OCEAN_ELLIPSOIDAL_CDLOD`), per-slice
 * bind-group resolver, and instanced draw submission for `WebGPUOceanRenderer.ts`.
 *
 * Lazily allocates the static `65x65` `[0, 1]^2` unit-grid vertex/index buffers,
 * the `cdlodNodes` read-only storage buffer (`@group(0) @binding(12)`), and the
 * `hullExclusions` read-only storage buffer (`@group(0) @binding(13)`) only when
 * `wholeEarthCdlod` is enabled, keeping default planar `OceanSurfacePrimitive`
 * resource counts and bind groups byte-identical when off.
 *
 * @private
 */
import {
  CDLOD_GRID_QUADS,
  CDLOD_NODE_BUFFER_BYTES,
  HULL_EXCLUSION_STRIDE_FLOATS,
  OCEAN_HULL_EXCLUSION_BUFFER_BYTES,
  createCdlodUnitGrid,
} from "../../Scene/EllipsoidalOceanQuadtree.js";
import Pass from "../Pass.js";
import {
  makeBindGroupLayout,
  sampler as samplerEntry,
  Stage,
  storageBuffer,
  texture as textureEntry,
  uniformBuffer,
} from "./WebGPUBindGroupLayoutHelpers.js";
import type { WebGPUContext } from "./WebGPUContext.js";
import WebGPUDrawCommand from "./WebGPUDrawCommand.js";
import { stageFrameBufferWrite } from "./WebGPUFrameUploadRing.js";
import {
  resolveCdlodNodeUploadBytes,
  writeOceanSlice0UniformsCoalesced,
} from "./WebGPUOceanCdlodDirty.js";
import { getPlaceholderHydroFlowBuffer } from "./WebGPUHydroFlowBuffer.js";
import { resolveOceanFoamLutResources } from "./WebGPUOceanFoamLut.js";
import { resolveOceanReflectionProbeBinding } from "./WebGPUOceanReflectionProbe.js";
import { resolveOceanToroidalClipmapResources } from "./WebGPUOceanToroidalClipmap.js";
import {
  hasOceanCdlodViewHandlesChanged,
  shouldUploadHullExclusionBuffer,
} from "./WebGPUOceanLifecycle.js";
import {
  ensureOceanCdlodIndirectCullResources,
  recordOceanCdlodIndirectCull,
  warmOceanCdlodIndirectPipelinesAsync,
  type OceanCdlodDrawOptions,
} from "./WebGPUOceanCdlodIndirect.js";
import { buildOceanSurfacePipelineDescriptor } from "./WebGPUOceanPipelineSetup.js";
import {
  CAMERA_UNIFORM_FLOATS,
  OCEAN_ATMO_BUFFER_OFFSET,
  OCEAN_ATMO_UNIFORM_FLOATS,
  OCEAN_UNIFORM_FLOATS,
  packOceanAtmosphereUniforms,
  packOceanCameraUniforms,
  packOceanViewAndRefractionTail,
  resolveLiveCloudShadowView,
  resolveOceanRefractionDepthView,
  type OceanSliceSlot,
} from "./WebGPUOceanDrawUniforms.js";
import type { OceanCache, OceanDrawState } from "./WebGPUOceanComputeChain.js";
import type { WebGPURenderPipelineDescriptor } from "./WebGPURenderPipelineCache.js";

export function ensureOceanCdlodResources(
  device: GPUDevice,
  cache: OceanCache,
): void {
  if (!cache.cdlodGridVertexBuffer || !cache.cdlodGridIndexBuffer) {
    const { vertices, indices } = createCdlodUnitGrid(CDLOD_GRID_QUADS);
    const vb = device.createBuffer({
      label: "Ocean CDLOD unit grid VB",
      size: vertices.byteLength,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(vb, 0, vertices as Float32Array<ArrayBuffer>);
    const ib = device.createBuffer({
      label: "Ocean CDLOD unit grid IB",
      size: indices.byteLength,
      usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(ib, 0, indices as Uint32Array<ArrayBuffer>);
    cache.cdlodGridVertexBuffer = vb;
    cache.cdlodGridIndexBuffer = ib;
    cache.cdlodGridIndexCount = indices.length;
  }

  if (!cache.cdlodNodeBuffer) {
    cache.cdlodNodeBuffer = device.createBuffer({
      label: "Ocean CDLOD nodes",
      size: CDLOD_NODE_BUFFER_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
  }

  if (!cache.hullExclusionBuffer) {
    cache.hullExclusionBuffer = device.createBuffer({
      label: "Ocean hull OBB exclusions",
      size: OCEAN_HULL_EXCLUSION_BUFFER_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    cache._hullUploadInit = false;
  }

  if (!cache.cdlodBindGroupLayout) {
    cache.cdlodBindGroupLayout = makeBindGroupLayout(
      device,
      "Ocean CDLOD render BGL",
      [
        uniformBuffer(0, Stage.VERTEX_FRAGMENT),
        uniformBuffer(1, Stage.VERTEX_FRAGMENT),
        textureEntry(2, Stage.VERTEX_FRAGMENT, {
          sampleType: "float",
          viewDimension: "2d-array",
        }),
        samplerEntry(3, Stage.VERTEX_FRAGMENT, "filtering"),
        textureEntry(4, Stage.VERTEX_FRAGMENT, {
          sampleType: "float",
          viewDimension: "2d-array",
        }),
        textureEntry(5, Stage.VERTEX_FRAGMENT, { sampleType: "float" }),
        textureEntry(6, Stage.VERTEX_FRAGMENT, {
          sampleType: "unfilterable-float",
        }),
        textureEntry(7, Stage.VERTEX_FRAGMENT, {
          sampleType: "float",
          viewDimension: "2d-array",
        }),
        storageBuffer(8, Stage.VERTEX_FRAGMENT, { readOnly: true }),
        uniformBuffer(9, Stage.VERTEX_FRAGMENT),
        textureEntry(10, Stage.VERTEX_FRAGMENT, { sampleType: "float" }),
        textureEntry(11, Stage.VERTEX_FRAGMENT, { sampleType: "float" }),
        storageBuffer(12, Stage.VERTEX_FRAGMENT, { readOnly: true }),
        storageBuffer(13, Stage.VERTEX_FRAGMENT, { readOnly: true }),
        textureEntry(14, Stage.VERTEX_FRAGMENT, { sampleType: "float" }),
        textureEntry(15, Stage.VERTEX_FRAGMENT, { sampleType: "float" }),
        storageBuffer(16, Stage.FRAGMENT, { readOnly: true }),
        uniformBuffer(17, Stage.VERTEX_FRAGMENT),
        textureEntry(18, Stage.VERTEX_FRAGMENT, {
          sampleType: "float",
          viewDimension: "2d-array",
        }),
        textureEntry(19, Stage.FRAGMENT, { sampleType: "float" }),
        textureEntry(20, Stage.FRAGMENT, { sampleType: "float" }),
        samplerEntry(21, Stage.FRAGMENT, "filtering"),
      ],
    );
  }

  if (!cache.cdlodPipelineLayout) {
    cache.cdlodPipelineLayout = device.createPipelineLayout({
      bindGroupLayouts: [cache.cdlodBindGroupLayout],
    });
  }
}

export function buildOceanCdlodPipelineDescriptor(
  device: GPUDevice,
  cdlodPipelineLayout: GPUPipelineLayout,
  sceneFormat: GPUTextureFormat,
  sampleCount: number,
  logDepthActive: boolean,
  mrtActive: boolean,
  useShaderF16 = false,
): {
  renderModule: GPUShaderModule;
  renderPipelineDescriptor: WebGPURenderPipelineDescriptor;
} {
  return buildOceanSurfacePipelineDescriptor(
    device,
    cdlodPipelineLayout,
    sceneFormat,
    sampleCount,
    logDepthActive,
    mrtActive,
    useShaderF16,
    true,
  );
}

function createCdlodBindGroupPair(
  device: GPUDevice,
  cache: OceanCache,
  cameraUB: GPUBuffer,
  oceanUB: GPUBuffer,
  liveRefractionView: GPUTextureView | null,
  liveGlobeDepthView: GPUTextureView | null,
  liveCloudShadowView: GPUTextureView | null,
  liveGodRaysView: GPUTextureView | null,
  liveCoastalSweView: GPUTextureView | null,
  toroidalUniformBuffer: GPUBuffer,
  toroidalClipmapView: GPUTextureView,
  labelPrefix: string,
  draw?: OceanDrawState,
): [GPUBindGroup, GPUBindGroup] {
  const dispView =
    cache.displacementSampleView ??
    (cache.displacementSampleView = cache.displacementTexture!.createView({
      dimension: "2d-array",
    }));
  const fallback2DView =
    cache.displacementFallback2DView ??
    (cache.displacementFallback2DView = cache.displacementTexture!.createView({
      dimension: "2d",
      baseArrayLayer: 0,
      arrayLayerCount: 1,
      baseMipLevel: 0,
      mipLevelCount: 1,
    }));
  const slopeView =
    cache.slopeSampleView ??
    (cache.slopeSampleView = cache.slopeTexture!.createView({
      dimension: "2d-array",
    }));
  const foamView0 =
    cache.foamSampleViews[0] ??
    (cache.foamSampleViews[0] = cache.foamHistory[0].createView({
      dimension: "2d-array",
    }));
  const foamView1 =
    cache.foamSampleViews[1] ??
    (cache.foamSampleViews[1] = cache.foamHistory[1].createView({
      dimension: "2d-array",
    }));
  const oceanBytes = OCEAN_UNIFORM_FLOATS * 4;
  const atmoBytes = OCEAN_ATMO_UNIFORM_FLOATS * 4;

  const makeSlot = (slotIdx: 0 | 1, foamView: GPUTextureView): GPUBindGroup =>
    device.createBindGroup({
      label: `${labelPrefix} [${slotIdx}]`,
      layout: cache.cdlodBindGroupLayout!,
      entries: [
        { binding: 0, resource: { buffer: cameraUB } },
        {
          binding: 1,
          resource: { buffer: oceanUB, offset: 0, size: oceanBytes },
        },
        { binding: 2, resource: dispView },
        { binding: 3, resource: cache.displacementSampler! },
        { binding: 4, resource: slopeView },
        { binding: 5, resource: liveRefractionView ?? fallback2DView },
        { binding: 6, resource: liveGlobeDepthView ?? fallback2DView },
        { binding: 7, resource: foamView },
        {
          binding: 8,
          resource: {
            buffer: (draw?.vesselEmitterBuffer ?? cache.vesselEmitterBuffer)!,
          },
        },
        {
          binding: 9,
          resource: {
            buffer: (draw?.oceanUniformBuffer ?? cache.oceanUniformBuffer)!,
            offset: OCEAN_ATMO_BUFFER_OFFSET,
            size: atmoBytes,
          },
        },
        { binding: 10, resource: liveCloudShadowView ?? fallback2DView },
        { binding: 11, resource: liveGodRaysView ?? fallback2DView },
        { binding: 12, resource: { buffer: cache.cdlodNodeBuffer! } },
        { binding: 13, resource: { buffer: cache.hullExclusionBuffer! } },
        { binding: 14, resource: liveCoastalSweView ?? fallback2DView },
        { binding: 15, resource: cache.wakeFieldView ?? fallback2DView },
        {
          binding: 16,
          resource: {
            buffer:
              cache.hydroFlowBuffer ?? getPlaceholderHydroFlowBuffer(device),
          },
        },
        { binding: 17, resource: { buffer: toroidalUniformBuffer } },
        { binding: 18, resource: toroidalClipmapView },
        {
          binding: 19,
          resource: resolveOceanFoamLutResources(device).foamLutView,
        },
        {
          binding: 20,
          resource: resolveOceanReflectionProbeBinding(device, draw ?? cache)
            .probeView,
        },
        {
          binding: 21,
          resource: resolveOceanReflectionProbeBinding(device, draw ?? cache)
            .clampSampler,
        },
      ],
    });

  return [makeSlot(0, foamView0), makeSlot(1, foamView1)];
}

export function rebuildOceanCdlodRenderBindGroup(
  device: GPUDevice,
  cache: OceanCache,
  context: WebGPUContext,
  draw: OceanDrawState = cache,
): GPUBindGroup {
  ensureOceanCdlodResources(device, cache);
  const liveRefractionView = context._refractionSceneView ?? null;
  const liveGlobeDepthView = resolveOceanRefractionDepthView(context);
  const liveCloudShadowView = resolveLiveCloudShadowView(context, device, draw);
  const liveGodRaysView = cache.underwaterGodRaysView ?? null;
  const liveCoastalSweView = cache.coastalSweSurfaceView ?? null;
  const toroidal = resolveOceanToroidalClipmapResources(device, context);
  draw.cdlodBindGroups = createCdlodBindGroupPair(
    device,
    cache,
    draw.cameraUniformBuffer!,
    draw.oceanUniformBuffer!,
    liveRefractionView,
    liveGlobeDepthView,
    liveCloudShadowView,
    liveGodRaysView,
    liveCoastalSweView,
    toroidal.uniformBuffer,
    toroidal.clipmapView,
    "Ocean CDLOD render BG",
    draw,
  );
  const foamSlot: 0 | 1 =
    (draw.drawFoamIndex ?? cache.activeFoamIndex) === 1 ? 1 : 0;
  draw.cdlodBindGroup = draw.cdlodBindGroups[foamSlot];
  draw._lastCdlodRefractionView = liveRefractionView;
  draw._lastCdlodGlobeDepthView = liveGlobeDepthView;
  draw._lastCdlodCloudShadowView = liveCloudShadowView;
  draw._lastCdlodUnderwaterGodRaysView = liveGodRaysView;
  draw._lastCdlodCoastalSweView = liveCoastalSweView;
  draw._lastCdlodWakeFieldView = cache.wakeFieldView ?? null;
  draw._lastCdlodHydroFlowBuffer =
    cache.hydroFlowBuffer ?? getPlaceholderHydroFlowBuffer(device);
  draw._lastCdlodToroidalClipmapView = toroidal.liveView;
  draw._lastCdlodSkyCloudProbeView = resolveOceanReflectionProbeBinding(
    device,
    draw,
  ).probeView;
  return draw.cdlodBindGroup!;
}

export function resolveOceanCdlodRenderBindGroup(
  device: GPUDevice,
  cache: OceanCache,
  context: WebGPUContext,
  draw: OceanDrawState = cache,
): GPUBindGroup {
  const sliceIndex = context._currentFrustumIndex ?? 0;
  const us = context.uniformState;
  const liveRefractionView = context._refractionSceneView ?? null;
  const liveGlobeDepthView = resolveOceanRefractionDepthView(context);
  const liveCloudShadowView = resolveLiveCloudShadowView(context, device, draw);
  const liveGodRaysView = cache.underwaterGodRaysView ?? null;
  const liveCoastalSweView = cache.coastalSweSurfaceView ?? null;
  const toroidal = resolveOceanToroidalClipmapResources(device, context);
  const foamSlot: 0 | 1 =
    (draw.drawFoamIndex ?? cache.activeFoamIndex) === 1 ? 1 : 0;

  if (sliceIndex <= 0) {
    if (us) {
      packOceanCameraUniforms(us, context, draw.cameraUniformData, cache);
      packOceanViewAndRefractionTail(us, context, draw.oceanUniformData, cache);
      const ad =
        draw.oceanAtmoData ??
        cache.oceanAtmoData ??
        (draw.oceanAtmoData = new Float32Array(OCEAN_ATMO_UNIFORM_FLOATS));
      packOceanAtmosphereUniforms(
        us,
        context,
        draw._atmoSource ?? cache._atmoSource,
        ad,
        device,
        draw,
      );
      writeOceanSlice0UniformsCoalesced(
        device,
        draw,
        draw.cameraUniformData,
        draw.oceanUniformData,
        ad,
        true,
      );
    }
    if (
      !draw.cdlodBindGroups ||
      !draw.cdlodBindGroups[0] ||
      !draw.cdlodBindGroups[1] ||
      draw._lastCdlodRefractionView !== liveRefractionView ||
      draw._lastCdlodGlobeDepthView !== liveGlobeDepthView ||
      draw._lastCdlodCloudShadowView !== liveCloudShadowView ||
      draw._lastCdlodUnderwaterGodRaysView !== liveGodRaysView ||
      draw._lastCdlodCoastalSweView !== liveCoastalSweView ||
      draw._lastCdlodWakeFieldView !== (cache.wakeFieldView ?? null) ||
      draw._lastCdlodHydroFlowBuffer !==
        (cache.hydroFlowBuffer ?? getPlaceholderHydroFlowBuffer(device)) ||
      draw._lastCdlodToroidalClipmapView !== toroidal.liveView ||
      draw._lastCdlodSkyCloudProbeView !==
        resolveOceanReflectionProbeBinding(device, draw).probeView
    ) {
      return rebuildOceanCdlodRenderBindGroup(device, cache, context, draw);
    }
    draw.cdlodBindGroup = draw.cdlodBindGroups[foamSlot];
    return draw.cdlodBindGroup!;
  }

  if (!draw.cdlodSliceSlots) {
    draw.cdlodSliceSlots = new Map<number, OceanSliceSlot>();
  }
  let slot = draw.cdlodSliceSlots.get(sliceIndex);
  if (!slot) {
    const usage = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;
    slot = {
      cameraUB: device.createBuffer({
        label: `Ocean CDLOD camera UB [slice ${sliceIndex}]`,
        size: 256,
        usage,
      }),
      cameraData: new Float32Array(CAMERA_UNIFORM_FLOATS),
      oceanUB: device.createBuffer({
        label: `Ocean CDLOD UB [slice ${sliceIndex}]`,
        size: OCEAN_UNIFORM_FLOATS * 4,
        usage,
      }),
      oceanData: new Float32Array(OCEAN_UNIFORM_FLOATS),
      bindGroup: null,
      bindGroups: [null, null],
      refractionView: null,
      globeDepthView: null,
      cloudShadowView: null,
      godRaysView: null,
      coastalSweView: null,
      wakeFieldView: null,
      hydroFlowBuffer: null,
      toroidalClipmapView: null,
    };
    draw.cdlodSliceSlots.set(sliceIndex, slot);
  }

  slot.oceanData.set(draw.oceanUniformData);
  if (us) {
    packOceanCameraUniforms(us, context, slot.cameraData, cache);
    packOceanViewAndRefractionTail(us, context, slot.oceanData, cache);
  } else {
    slot.cameraData.set(draw.cameraUniformData);
  }
  stageFrameBufferWrite(device, slot.cameraUB, 0, slot.cameraData);
  stageFrameBufferWrite(device, slot.oceanUB, 0, slot.oceanData);

  const liveWakeFieldView = cache.wakeFieldView ?? null;
  const liveHydroFlowBuffer =
    cache.hydroFlowBuffer ?? getPlaceholderHydroFlowBuffer(device);
  if (
    !slot.bindGroups[0] ||
    !slot.bindGroups[1] ||
    slot.refractionView !== liveRefractionView ||
    slot.globeDepthView !== liveGlobeDepthView ||
    slot.cloudShadowView !== liveCloudShadowView ||
    slot.godRaysView !== liveGodRaysView ||
    slot.coastalSweView !== liveCoastalSweView ||
    slot.wakeFieldView !== liveWakeFieldView ||
    slot.hydroFlowBuffer !== liveHydroFlowBuffer ||
    slot.toroidalClipmapView !== toroidal.liveView ||
    slot.skyCloudProbeView !==
      resolveOceanReflectionProbeBinding(device, draw).probeView
  ) {
    slot.bindGroups = createCdlodBindGroupPair(
      device,
      cache,
      slot.cameraUB,
      slot.oceanUB,
      liveRefractionView,
      liveGlobeDepthView,
      liveCloudShadowView,
      liveGodRaysView,
      liveCoastalSweView,
      toroidal.uniformBuffer,
      toroidal.clipmapView,
      `Ocean CDLOD render BG [slice ${sliceIndex}]`,
      draw,
    );
    slot.refractionView = liveRefractionView;
    slot.globeDepthView = liveGlobeDepthView;
    slot.cloudShadowView = liveCloudShadowView;
    slot.godRaysView = liveGodRaysView;
    slot.coastalSweView = liveCoastalSweView;
    slot.wakeFieldView = liveWakeFieldView;
    slot.hydroFlowBuffer = liveHydroFlowBuffer;
    slot.toroidalClipmapView = toroidal.liveView;
    slot.skyCloudProbeView = resolveOceanReflectionProbeBinding(
      device,
      draw,
    ).probeView;
  }

  slot.bindGroup = slot.bindGroups[foamSlot];
  return slot.bindGroup!;
}

export { warmOceanCdlodIndirectPipelinesAsync, type OceanCdlodDrawOptions };

/**
 * Allocates the CDLOD resources and, on top of them, the indirect-cull
 * resources of `WebGPUOceanCdlodIndirect.ts`.
 */
export function ensureOceanCdlodIndirectResources(
  device: GPUDevice,
  cache: OceanCache,
): void {
  ensureOceanCdlodResources(device, cache);
  ensureOceanCdlodIndirectCullResources(device, cache);
}

export function uploadAndConfigureOceanCdlodDraw(
  device: GPUDevice,
  cache: OceanCache,
  wgpuContext: WebGPUContext,
  nodeData: Float32Array | undefined,
  leafCount: number,
  hullData: Float32Array | undefined,
  options?: OceanCdlodDrawOptions,
  draw: OceanDrawState = cache,
): WebGPUDrawCommand | null {
  if (!(leafCount > 0) || !nodeData) {
    return null;
  }
  const useIndirect = options?.gpuIndirectCull === true;
  ensureOceanCdlodResources(device, cache);
  if (useIndirect) {
    recordOceanCdlodIndirectCull(
      device,
      cache,
      wgpuContext,
      nodeData,
      leafCount,
      options!,
    );
  } else {
    const directBytes = resolveCdlodNodeUploadBytes(
      cache,
      nodeData,
      leafCount,
      cache.cdlodNodeBuffer!.size,
    );
    if (directBytes > 0) {
      stageFrameBufferWrite(
        device,
        cache.cdlodNodeBuffer!,
        0,
        nodeData.buffer as ArrayBuffer,
        nodeData.byteOffset,
        directBytes,
      );
    }
  }
  if (
    hullData &&
    shouldUploadHullExclusionBuffer(
      cache,
      hullData,
      options?.hullExclusionCount,
      HULL_EXCLUSION_STRIDE_FLOATS,
    )
  ) {
    device.queue.writeBuffer(
      cache.hullExclusionBuffer!,
      0,
      hullData as Float32Array<ArrayBuffer>,
    );
  }

  if (
    hasOceanCdlodViewHandlesChanged(
      draw,
      wgpuContext,
      device,
      cache,
      resolveOceanRefractionDepthView,
      resolveLiveCloudShadowView,
    )
  ) {
    draw.cdlodBindGroup = null;
    draw.cdlodBindGroups = [null, null];
  }
  const activeFoam: 0 | 1 =
    (draw.drawFoamIndex ?? cache.activeFoamIndex) === 1 ? 1 : 0;
  draw.cdlodBindGroup = draw.cdlodBindGroups?.[activeFoam] ?? null;
  if (!draw.cdlodBindGroup) {
    rebuildOceanCdlodRenderBindGroup(device, cache, wgpuContext, draw);
  }

  const activePipeline =
    options?.renderPipelineOverride ?? draw.renderPipeline!;
  (draw as { _resolverCtx?: WebGPUContext })._resolverCtx = wgpuContext;
  if (!draw.command) {
    draw.command = new WebGPUDrawCommand({
      pipeline: activePipeline,
      bindGroups: [draw.cdlodBindGroup!],
      bindGroupResolvers: [
        () =>
          resolveOceanCdlodRenderBindGroup(
            device,
            cache,
            (draw as { _resolverCtx?: WebGPUContext })._resolverCtx ??
              wgpuContext,
            draw,
          ),
      ],
      vertexBuffers: [cache.cdlodGridVertexBuffer!],
      indexBuffer: cache.cdlodGridIndexBuffer!,
      indexFormat: "uint32",
      indexCount: cache.cdlodGridIndexCount ?? 0,
      instanceCount: leafCount,
      pass: Pass.OPAQUE,
      _isOceanSurface: true,
    });
  }
  const cmd = draw.command;
  cmd.pipeline = activePipeline;
  cmd.bindGroups[0] = draw.cdlodBindGroup!;
  cmd.bindGroup = cmd.bindGroups[0];
  cmd.vertexBuffers[0] = cache.cdlodGridVertexBuffer!;
  cmd.indexBuffer = cache.cdlodGridIndexBuffer!;
  cmd.indexCount = cache.cdlodGridIndexCount ?? 0;
  cmd.instanceCount = leafCount;
  cmd.drawIndirectBuffer = useIndirect
    ? (cache.cdlodIndirectArgsBuffer ?? undefined)
    : undefined;
  cmd.drawIndirectOffset = 0;
  cmd.boundingVolume = undefined;
  cmd.cull = false;
  cmd._isOceanSurface = true;
  return cmd;
}
