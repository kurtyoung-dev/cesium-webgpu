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
import { Cartesian3, EncodedCartesian3 } from "@cesium/core";
import OceanCdlodIndirectWGSL from "../../Shaders/WebGPU/Ocean/OceanCdlodIndirect.js";
import OceanSurfaceWGSL from "../../Shaders/WebGPU/Ocean/OceanSurface.js";
import {
  CDLOD_GRID_QUADS,
  CDLOD_INDIRECT_NODE_BUFFER_BYTES,
  CDLOD_MAX_INDIRECT_CANDIDATES,
  CDLOD_NODE_BUFFER_BYTES,
  CDLOD_NODE_STRIDE_BYTES,
  HULL_EXCLUSION_STRIDE_FLOATS,
  OCEAN_HULL_EXCLUSION_BUFFER_BYTES,
  createCdlodUnitGrid,
} from "../../Scene/EllipsoidalOceanQuadtree.js";
import Pass from "../Pass.js";
import { resolveSceneDepthStencil } from "./WebGPUDepthConfig.js";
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
import { getAvailableFrameCommandEncoder } from "./WebGPUFrameCommandEncoder.js";
import {
  CDLOD_GRID_VERTEX_LAYOUT,
  getOceanFragmentConstants,
  hasOceanCdlodViewHandlesChanged,
  resolveOceanSurfaceShaderSource,
  safeDestroyGpuHandle,
  shouldUploadHullExclusionBuffer,
} from "./WebGPUOceanLifecycle.js";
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
import {
  getOceanShaderModuleCache,
  type OceanCache,
  type OceanDrawState,
} from "./WebGPUOceanComputeChain.js";
import type { WebGPURenderPipelineDescriptor } from "./WebGPURenderPipelineCache.js";
import { makeSceneFBTargets } from "./WebGPUSceneFBTargetHelpers.js";
import {
  ShaderDefine,
  ShaderDefineExt,
  ShaderSourceId,
} from "./WebGPUShaderDefines.js";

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
  const renderModule = getOceanShaderModuleCache(device).getOrCreate(
    ShaderSourceId.OCEAN_SURFACE,
    resolveOceanSurfaceShaderSource(OceanSurfaceWGSL, useShaderF16),
    logDepthActive ? ShaderDefine.LOG_DEPTH : 0,
    "Ocean CDLOD surface",
    useShaderF16 ? 1 : 0,
    0,
    ShaderDefineExt.OCEAN_ELLIPSOIDAL_CDLOD,
  );
  const baseDs: GPUDepthStencilState = {
    format: "depth24plus-stencil8",
    depthWriteEnabled: true,
    depthCompare: "less-equal",
  };
  const resolvedDs = resolveSceneDepthStencil(device, baseDs);
  const renderPipelineDescriptor: WebGPURenderPipelineDescriptor = {
    name: `Ocean CDLOD pipeline [${sceneFormat}/ms=${sampleCount}/mrt=${mrtActive ? 1 : 0}/ld=${logDepthActive ? 1 : 0}${useShaderF16 ? "/f16=1" : ""}]`,
    layout: cdlodPipelineLayout,
    vertex: {
      module: renderModule,
      entryPoint: "vertexMain",
      buffers: CDLOD_GRID_VERTEX_LAYOUT,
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
  const foamSlot: 0 | 1 =
    (draw.drawFoamIndex ?? cache.activeFoamIndex) === 1 ? 1 : 0;

  if (sliceIndex <= 0) {
    if (us) {
      packOceanCameraUniforms(us, context, draw.cameraUniformData, cache);
      device.queue.writeBuffer(
        draw.cameraUniformBuffer!,
        0,
        draw.cameraUniformData,
      );
      packOceanViewAndRefractionTail(us, context, draw.oceanUniformData, cache);
      device.queue.writeBuffer(
        draw.oceanUniformBuffer!,
        0,
        draw.oceanUniformData,
      );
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
      device.queue.writeBuffer(
        draw.oceanUniformBuffer!,
        OCEAN_ATMO_BUFFER_OFFSET,
        ad.buffer,
        ad.byteOffset,
        ad.byteLength,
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
      draw._lastCdlodWakeFieldView !== (cache.wakeFieldView ?? null)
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
    slot = {
      cameraUB: device.createBuffer({
        label: `Ocean CDLOD camera UB [slice ${sliceIndex}]`,
        size: 256,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      }),
      cameraData: new Float32Array(CAMERA_UNIFORM_FLOATS),
      oceanUB: device.createBuffer({
        label: `Ocean CDLOD UB [slice ${sliceIndex}]`,
        size: OCEAN_UNIFORM_FLOATS * 4,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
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
  device.queue.writeBuffer(slot.cameraUB, 0, slot.cameraData);
  device.queue.writeBuffer(slot.oceanUB, 0, slot.oceanData);

  const liveWakeFieldView = cache.wakeFieldView ?? null;
  if (
    !slot.bindGroups[0] ||
    !slot.bindGroups[1] ||
    slot.refractionView !== liveRefractionView ||
    slot.globeDepthView !== liveGlobeDepthView ||
    slot.cloudShadowView !== liveCloudShadowView ||
    slot.godRaysView !== liveGodRaysView ||
    slot.coastalSweView !== liveCoastalSweView ||
    slot.wakeFieldView !== liveWakeFieldView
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
      `Ocean CDLOD render BG [slice ${sliceIndex}]`,
      draw,
    );
    slot.refractionView = liveRefractionView;
    slot.globeDepthView = liveGlobeDepthView;
    slot.cloudShadowView = liveCloudShadowView;
    slot.godRaysView = liveGodRaysView;
    slot.coastalSweView = liveCoastalSweView;
    slot.wakeFieldView = liveWakeFieldView;
  }

  slot.bindGroup = slot.bindGroups[foamSlot];
  return slot.bindGroup!;
}

export interface OceanCdlodDrawOptions {
  gpuIndirectCull?: boolean;
  frameState?: unknown;
  occupancyTexture?: GPUTexture | GPUTextureView | null;
  renderPipelineOverride?: GPURenderPipeline;
  hullExclusionCount?: number;
}

const CDLOD_INDIRECT_ARGS_BYTES = 20;
const CDLOD_CULL_UNIFORM_BYTES = 160;
const CDLOD_INDIRECT_WORKGROUP_SIZE = 64;
const CDLOD_WAVE_MARGIN_METERS = 40.0;
const CDLOD_MIN_WATER_OCCUPANCY = 0.05;
const CDLOD_INDIRECT_PASS_DESCRIPTOR: Readonly<GPUComputePassDescriptor> =
  Object.freeze({ label: "Ocean CDLOD indirect cull" });
const scratchCullCamEnc = {
  high: new Cartesian3(),
  low: new Cartesian3(),
};

function resolveOccupancyBinding(
  cache: OceanCache,
  raw: GPUTexture | GPUTextureView | null | undefined,
): { view: GPUTextureView; width: number; height: number } {
  if (raw && typeof (raw as GPUTexture).createView === "function") {
    const tex = raw as GPUTexture;
    return {
      view: tex.createView({ dimension: "2d" }),
      width: Math.max(1, tex.width | 0),
      height: Math.max(1, tex.height | 0),
    };
  }
  if (raw) {
    const viewObj = raw as GPUTextureView & {
      texture?: { width?: number; height?: number };
    };
    const w = viewObj.texture?.width ?? 0;
    const h = viewObj.texture?.height ?? 0;
    return { view: viewObj, width: w | 0, height: h | 0 };
  }
  return {
    view: cache.cdlodFallbackOccupancyView!,
    width: 0,
    height: 0,
  };
}

export function ensureOceanCdlodIndirectResources(
  device: GPUDevice,
  cache: OceanCache,
): void {
  ensureOceanCdlodResources(device, cache);
  if (
    !cache.cdlodNodeBuffer ||
    cache.cdlodNodeBuffer.size < CDLOD_INDIRECT_NODE_BUFFER_BYTES
  ) {
    safeDestroyGpuHandle(cache.cdlodNodeBuffer);
    cache.cdlodNodeBuffer = device.createBuffer({
      label: "Ocean CDLOD nodes (indirect compact)",
      size: CDLOD_INDIRECT_NODE_BUFFER_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    cache.cdlodBindGroup = null;
    cache.cdlodBindGroups = [null, null];
    if (cache.cdlodSliceSlots) {
      for (const slot of cache.cdlodSliceSlots.values()) {
        slot.bindGroup = null;
        slot.bindGroups = [null, null];
      }
    }
    cache.cdlodIndirectBindGroup = null;
  }

  if (!cache.cdlodCandidateBuffer) {
    cache.cdlodCandidateBuffer = device.createBuffer({
      label: "Ocean CDLOD candidate nodes",
      size: CDLOD_INDIRECT_NODE_BUFFER_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
  }
  if (!cache.cdlodIndirectArgsBuffer) {
    cache.cdlodIndirectArgsBuffer = device.createBuffer({
      label: "Ocean CDLOD DrawIndexedIndirectArgs",
      size: CDLOD_INDIRECT_ARGS_BYTES,
      usage:
        GPUBufferUsage.INDIRECT |
        GPUBufferUsage.STORAGE |
        GPUBufferUsage.COPY_DST |
        GPUBufferUsage.COPY_SRC,
    });
  }
  if (!cache.cdlodCullUniformBuffer) {
    cache.cdlodCullUniformBuffer = device.createBuffer({
      label: "Ocean CDLOD cull params",
      size: CDLOD_CULL_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }
  if (!cache.cdlodCullUniformScratch) {
    cache.cdlodCullUniformScratch = new ArrayBuffer(CDLOD_CULL_UNIFORM_BYTES);
  }
  if (!cache.cdlodFallbackOccupancyTex || !cache.cdlodFallbackOccupancyView) {
    const tex = device.createTexture({
      label: "Ocean CDLOD fallback occupancy",
      size: { width: 1, height: 1, depthOrArrayLayers: 1 },
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture(
      { texture: tex },
      new Uint8Array([255, 255, 255, 255]),
      { bytesPerRow: 4, rowsPerImage: 1 },
      { width: 1, height: 1, depthOrArrayLayers: 1 },
    );
    cache.cdlodFallbackOccupancyTex = tex;
    cache.cdlodFallbackOccupancyView = tex.createView({ dimension: "2d" });
  }
  if (!cache.cdlodIndirectBGL) {
    cache.cdlodIndirectBGL = makeBindGroupLayout(
      device,
      "Ocean CDLOD indirect cull BGL",
      [
        storageBuffer(0, Stage.COMPUTE, { readOnly: true }),
        storageBuffer(1, Stage.COMPUTE, { readOnly: false }),
        storageBuffer(2, Stage.COMPUTE, { readOnly: false }),
        uniformBuffer(3, Stage.COMPUTE),
        textureEntry(4, Stage.COMPUTE, { sampleType: "unfilterable-float" }),
      ],
    );
  }
  if (!cache.cdlodIndirectResetPipeline || !cache.cdlodIndirectCullPipeline) {
    const layout = device.createPipelineLayout({
      bindGroupLayouts: [cache.cdlodIndirectBGL],
    });
    const module = getOceanShaderModuleCache(device).getOrCreate(
      ShaderSourceId.OCEAN_CDLOD_INDIRECT,
      OceanCdlodIndirectWGSL,
      0,
      "Ocean CDLOD indirect cull",
    );
    cache.cdlodIndirectResetPipeline = device.createComputePipeline({
      label: "Ocean CDLOD indirect reset pipeline",
      layout,
      compute: { module, entryPoint: "resetCdlodIndirectArgs" },
    });
    cache.cdlodIndirectCullPipeline = device.createComputePipeline({
      label: "Ocean CDLOD indirect cull pipeline",
      layout,
      compute: { module, entryPoint: "cullAndCompactCdlodNodes" },
    });
  }
}

/**
 * Pre-warms Ocean CDLOD indirect reset + cull compute pipelines via
 * `createComputePipelineAsync` so first-frame cull hits precompiled pipelines.
 */
export function warmOceanCdlodIndirectPipelinesAsync(
  device: GPUDevice,
  cache: OceanCache,
): Promise<void> {
  if (
    typeof device.createComputePipelineAsync !== "function" ||
    (cache.cdlodIndirectResetPipeline && cache.cdlodIndirectCullPipeline)
  ) {
    return Promise.resolve();
  }
  if (!cache.cdlodIndirectBGL) {
    cache.cdlodIndirectBGL = makeBindGroupLayout(
      device,
      "Ocean CDLOD indirect cull BGL",
      [
        storageBuffer(0, Stage.COMPUTE, { readOnly: true }),
        storageBuffer(1, Stage.COMPUTE, { readOnly: false }),
        storageBuffer(2, Stage.COMPUTE, { readOnly: false }),
        uniformBuffer(3, Stage.COMPUTE),
        textureEntry(4, Stage.COMPUTE, { sampleType: "unfilterable-float" }),
      ],
    );
  }
  const layout = device.createPipelineLayout({
    bindGroupLayouts: [cache.cdlodIndirectBGL],
  });
  const module = getOceanShaderModuleCache(device).getOrCreate(
    ShaderSourceId.OCEAN_CDLOD_INDIRECT,
    OceanCdlodIndirectWGSL,
    0,
    "Ocean CDLOD indirect cull",
  );
  const pReset = device
    .createComputePipelineAsync({
      label: "Ocean CDLOD indirect reset pipeline",
      layout,
      compute: { module, entryPoint: "resetCdlodIndirectArgs" },
    })
    .then((p) => {
      if (!cache.cdlodIndirectResetPipeline) {
        cache.cdlodIndirectResetPipeline = p;
      }
    })
    .catch(() => {});
  const pCull = device
    .createComputePipelineAsync({
      label: "Ocean CDLOD indirect cull pipeline",
      layout,
      compute: { module, entryPoint: "cullAndCompactCdlodNodes" },
    })
    .then((p) => {
      if (!cache.cdlodIndirectCullPipeline) {
        cache.cdlodIndirectCullPipeline = p;
      }
    })
    .catch(() => {});
  return Promise.all([pReset, pCull]).then(() => {});
}

function recordOceanCdlodIndirectCull(
  device: GPUDevice,
  cache: OceanCache,
  wgpuContext: WebGPUContext,
  nodeData: Float32Array,
  candidateCount: number,
  options: OceanCdlodDrawOptions,
): void {
  ensureOceanCdlodIndirectResources(device, cache);
  const clampedCandidates = Math.min(
    CDLOD_MAX_INDIRECT_CANDIDATES,
    Math.max(1, candidateCount | 0),
  );
  const uploadBytes = Math.min(
    nodeData.byteLength,
    clampedCandidates * CDLOD_NODE_STRIDE_BYTES,
  );
  device.queue.writeBuffer(
    cache.cdlodCandidateBuffer!,
    0,
    nodeData.buffer as ArrayBuffer,
    nodeData.byteOffset,
    uploadBytes,
  );

  const occ = resolveOccupancyBinding(cache, options.occupancyTexture);
  if (
    !cache.cdlodIndirectBindGroup ||
    cache._lastCdlodOccupancyView !== occ.view
  ) {
    cache.cdlodIndirectBindGroup = device.createBindGroup({
      label: "Ocean CDLOD indirect cull BG",
      layout: cache.cdlodIndirectBGL!,
      entries: [
        { binding: 0, resource: { buffer: cache.cdlodCandidateBuffer! } },
        { binding: 1, resource: { buffer: cache.cdlodNodeBuffer! } },
        { binding: 2, resource: { buffer: cache.cdlodIndirectArgsBuffer! } },
        { binding: 3, resource: { buffer: cache.cdlodCullUniformBuffer! } },
        { binding: 4, resource: occ.view },
      ],
    });
    cache._lastCdlodOccupancyView = occ.view;
  }

  const scratch = cache.cdlodCullUniformScratch!;
  const u32 = new Uint32Array(scratch);
  const f32 = new Float32Array(scratch);
  u32.fill(0);
  const fs = options.frameState as
    | {
        camera?: { positionWC?: Cartesian3 };
        cullingVolume?: {
          planes?: ReadonlyArray<{
            x: number;
            y: number;
            z: number;
            w: number;
          }>;
        };
      }
    | undefined;
  const rawCam =
    fs?.camera?.positionWC ??
    (
      wgpuContext.uniformState as unknown as {
        cameraPosition?: Cartesian3;
      }
    )?.cameraPosition;
  const camX = rawCam?.x ?? 0.0;
  const camY = rawCam?.y ?? 0.0;
  const camZ = rawCam?.z ?? 0.0;
  if (rawCam) {
    EncodedCartesian3.fromCartesian(rawCam, scratchCullCamEnc);
  } else {
    scratchCullCamEnc.high.x = 0.0;
    scratchCullCamEnc.high.y = 0.0;
    scratchCullCamEnc.high.z = 0.0;
    scratchCullCamEnc.low.x = 0.0;
    scratchCullCamEnc.low.y = 0.0;
    scratchCullCamEnc.low.z = 0.0;
  }

  const rawPlanes = fs?.cullingVolume?.planes ?? [];
  const planeCount = Math.min(6, rawPlanes.length);
  u32[0] = clampedCandidates;
  u32[1] = CDLOD_MAX_INDIRECT_CANDIDATES;
  u32[2] = cache.cdlodGridIndexCount ?? 0;
  u32[3] = planeCount;
  u32[4] = rawCam ? 1 : 0;
  u32[5] = 1;
  u32[6] = occ.width;
  u32[7] = occ.height;
  f32[8] = scratchCullCamEnc.high.x;
  f32[9] = scratchCullCamEnc.high.y;
  f32[10] = scratchCullCamEnc.high.z;
  f32[11] = CDLOD_WAVE_MARGIN_METERS;
  f32[12] = scratchCullCamEnc.low.x;
  f32[13] = scratchCullCamEnc.low.y;
  f32[14] = scratchCullCamEnc.low.z;
  f32[15] = CDLOD_MIN_WATER_OCCUPANCY;

  for (let i = 0; i < planeCount; i++) {
    const pl = rawPlanes[i]!;
    const len = Math.hypot(pl.x, pl.y, pl.z);
    const invLen = len > 1.0e-12 ? 1.0 / len : 1.0;
    const nx = pl.x * invLen;
    const ny = pl.y * invLen;
    const nz = pl.z * invLen;
    const dRte = (pl.x * camX + pl.y * camY + pl.z * camZ + pl.w) * invLen;
    const base = 16 + i * 4;
    f32[base] = nx;
    f32[base + 1] = ny;
    f32[base + 2] = nz;
    f32[base + 3] = dRte;
  }
  device.queue.writeBuffer(cache.cdlodCullUniformBuffer!, 0, scratch);

  const frameEncoder = getAvailableFrameCommandEncoder(wgpuContext);
  const enc =
    frameEncoder ??
    device.createCommandEncoder({ label: "Ocean CDLOD indirect cull" });
  const pass = enc.beginComputePass(
    wgpuContext.withComputePassTimestamps?.(CDLOD_INDIRECT_PASS_DESCRIPTOR) ??
      CDLOD_INDIRECT_PASS_DESCRIPTOR,
  );
  pass.setPipeline(cache.cdlodIndirectResetPipeline!);
  pass.setBindGroup(0, cache.cdlodIndirectBindGroup!);
  pass.dispatchWorkgroups(1, 1, 1);
  pass.setPipeline(cache.cdlodIndirectCullPipeline!);
  pass.setBindGroup(0, cache.cdlodIndirectBindGroup!);
  pass.dispatchWorkgroups(
    Math.ceil(clampedCandidates / CDLOD_INDIRECT_WORKGROUP_SIZE),
    1,
    1,
  );
  pass.end();
  if (!frameEncoder) {
    device.queue.submit([enc.finish()]);
  }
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
    const directBytes = Math.min(
      nodeData.byteLength,
      cache.cdlodNodeBuffer!.size,
    );
    device.queue.writeBuffer(
      cache.cdlodNodeBuffer!,
      0,
      nodeData.buffer as ArrayBuffer,
      nodeData.byteOffset,
      directBytes,
    );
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
  if (!draw.command) {
    draw.command = new WebGPUDrawCommand({
      pipeline: activePipeline,
      bindGroups: [draw.cdlodBindGroup!],
      bindGroupResolvers: [
        () =>
          resolveOceanCdlodRenderBindGroup(device, cache, wgpuContext, draw),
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
  cmd.bindGroupResolvers = [
    () => resolveOceanCdlodRenderBindGroup(device, cache, wgpuContext, draw),
  ];
  cmd.vertexBuffers = [cache.cdlodGridVertexBuffer!];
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
