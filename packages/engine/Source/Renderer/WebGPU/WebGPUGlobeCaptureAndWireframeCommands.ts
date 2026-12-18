/// <reference types="@webgpu/types" />
import type { WebGPUGlobeBindGroupCache } from "./WebGPUGlobeBindGroupCache.js";
import type { WebGPUGlobeEclipseUniforms } from "./WebGPUGlobeEclipseUniforms.js";
import {
  createCameraUniformBuffer as createCameraUniformBufferHelper,
  type CameraUBHost,
} from "./WebGPUGlobeSurfaceCameraUB.js";
import {
  selectCapturePipeline as selectCapturePipelineHelper,
  type PipelineHost,
} from "./WebGPUGlobeSurfacePipelines.js";
import {
  getOrCreateTileBuffers as getOrCreateTileBuffersHelper,
  getTileKey as getTileKeyHelper,
} from "./WebGPUGlobeSurfaceTileBuffers.js";
import {
  createTileUniformBuffer as createTileUniformBufferHelper,
  type TileUBHost,
} from "./WebGPUGlobeSurfaceTileUB.js";
import type {
  ImageryGPUTexture,
  TileDrawDescriptor,
  TileGPUResources,
  WebGPUGlobeLogicalCounters,
} from "./WebGPUGlobeSurfaceTypes.js";
import {
  getOrCreateWireframeIndices as getOrCreateWireframeIndicesHelper,
  selectWireframePipeline as selectWireframePipelineHelper,
  type WireframeHost,
} from "./WebGPUGlobeSurfaceWireframe.js";
import { sliceGlobePassImageryLayers } from "./WebGPUGlobeFrameEffectsBindGroups.js";
import {
  resolvePassUseClipDistances,
  selectGlobePassBasePipelines,
  type GlobeTileHandle,
  type GlobeTilePassBatcherHost,
  type PreparedGlobeTileInputs,
  type SelectedGlobePassBasePipelines,
} from "./WebGPUGlobeTilePassBatcher.js";
import {
  prepareGlobePassBindGroupBundle,
  type GlobePassBindGroupHost,
  type PreparedGlobePassBundle,
} from "./WebGPUGlobeWaterAndMaterialBindGroups.js";
import type { WebGPURenderPipelineCache } from "./WebGPURenderPipelineCache.js";
import type { GPUBufferSlice } from "./WebGPUSharedTypes.js";
import { isWebGPULogDepthActive } from "./WebGPULogDepth.js";

export interface GlobeCaptureAndWireframeHost
  extends CameraUBHost, TileUBHost, WireframeHost, PipelineHost {
  _device: GPUDevice | null;
  _isInitialized: boolean;
  _centralPipelineCache: WebGPURenderPipelineCache | null;
  _bindGroupCache: WebGPUGlobeBindGroupCache;
  _eclipseUniforms: WebGPUGlobeEclipseUniforms;
  _placeholderEffectsBG: GPUBindGroup | null;
  _imagerySlotCount: number;
  _tileBufferCache: Map<string, TileGPUResources>;
  _imageryTextureCache: Map<string, ImageryGPUTexture>;
  _logicalCounters: WebGPUGlobeLogicalCounters | null;
  _tickOceanTier(
    tileProvider: CesiumGlobeTileProvider,
    frameState: CesiumFrameState | null | undefined,
    uniformState: CesiumUniformState | null | undefined,
  ): void;
  _getOrCreateBindGroup0(
    device: GPUDevice,
    cameraUB: GPUBufferSlice,
    tileUB: GPUBufferSlice,
    eclipseUB: GPUBufferSlice,
  ): { bindGroup: GPUBindGroup; dynamicOffsets: number[] };
  _createTextureBindGroup(
    device: GPUDevice,
    passLayers: CesiumTileImagery[],
  ): GPUBindGroup;
  _createWaterOceanBindGroup(
    device: GPUDevice,
    surfaceTile: CesiumGlobeSurfaceTile | null,
    tileProvider: CesiumGlobeTileProvider,
    tile?: { rectangle?: CesiumRectangle } | null,
  ): GPUBindGroup;
}

export interface PreparedWireframeTilePass {
  device: GPUDevice;
  mesh: CesiumTerrainMesh;
  gpuResources: TileGPUResources;
  wireIB: { buffer: GPUBuffer; count: number; format: GPUIndexFormat };
  pipeline: GPURenderPipeline;
}

function collectFirstPassReadyLayers(
  surfaceTile: CesiumGlobeSurfaceTile,
  slotLimit: number,
): CesiumTileImagery[] {
  const imageryCollection = surfaceTile.imagery;
  const readyLayers: CesiumTileImagery[] = [];
  if (imageryCollection) {
    for (let i = 0; i < imageryCollection.length; i++) {
      const tileImagery = imageryCollection[i];
      if (
        tileImagery &&
        tileImagery.readyImagery &&
        tileImagery.readyImagery.imageryLayer
      ) {
        readyLayers.push(tileImagery);
      }
    }
  }
  return readyLayers.slice(0, slotLimit);
}

export function ensureWireframeCentralCache(
  host: GlobeCaptureAndWireframeHost,
  frameState: CesiumFrameState,
): void {
  if (!host._centralPipelineCache) {
    host._centralPipelineCache =
      (
        frameState.context as unknown as {
          webgpuPipelineCache?: WebGPURenderPipelineCache | null;
        }
      ).webgpuPipelineCache ?? null;
  }
}

export interface PreparedPassSelectionResult {
  passLayers: CesiumTileImagery[];
  useClipDistances: boolean;
  selected: SelectedGlobePassBasePipelines;
}

export function prepareGlobePassSelection(
  host: GlobeTilePassBatcherHost,
  inputs: PreparedGlobeTileInputs,
  pass: number,
  frameState: CesiumFrameState,
  tileProvider: CesiumGlobeTileProvider,
): PreparedPassSelectionResult {
  const isSubsequentPass = pass > 0;
  const passLayers = sliceGlobePassImageryLayers(
    inputs.readyLayers,
    pass,
    inputs.imagerySlots,
    inputs.totalLayers,
    host._logicalCounters,
  );
  const useClipDistances = resolvePassUseClipDistances(
    frameState,
    tileProvider,
  );
  const selected = selectGlobePassBasePipelines(
    host,
    inputs.gpuResources,
    isSubsequentPass,
    inputs.flags.globeTranslucent,
    useClipDistances,
    inputs.flags.disableCulling,
    inputs.flags.debugWireframe,
    inputs.flags.debugFragmentMode,
  );
  return { passLayers, useClipDistances, selected };
}

export function prepareGlobePassBundleFromInputs(
  host: GlobePassBindGroupHost,
  inputs: PreparedGlobeTileInputs,
  passLayers: CesiumTileImagery[],
  isSubsequentPass: boolean,
  device: GPUDevice,
  tile: GlobeTileHandle,
  surfaceTile: CesiumGlobeSurfaceTile,
  tileProvider: CesiumGlobeTileProvider,
  frameState: CesiumFrameState,
  uniformState: CesiumUniformState,
  bindGroup3: GPUBindGroup,
): PreparedGlobePassBundle {
  return prepareGlobePassBindGroupBundle(
    host,
    device,
    tile,
    inputs.tileKey,
    surfaceTile,
    tileProvider,
    inputs.mesh,
    inputs.gpuResources,
    frameState,
    uniformState,
    passLayers,
    isSubsequentPass,
    inputs.flags.debugWireframe,
    inputs.flags.cameraUnderground,
    inputs.flags.globeTranslucent,
    inputs.eclipseUB,
    bindGroup3,
  );
}

export function prepareWireframeTilePass(
  host: GlobeCaptureAndWireframeHost,
  tile: {
    level: number;
    x: number;
    y: number;
    rectangle: CesiumRectangle;
    boundingVolume?: CesiumBoundingSphere;
  },
  surfaceTile: CesiumGlobeSurfaceTile,
  frameState: CesiumFrameState,
): PreparedWireframeTilePass | null {
  const device = host._device;
  if (!device) {
    return null;
  }
  const mesh = surfaceTile.renderedMesh || surfaceTile.mesh;
  if (!mesh) {
    return null;
  }
  host._bindGroupCache.beginFrame(frameState.frameNumber ?? 0);
  const tileKey = getTileKeyHelper(tile);
  const gpuResources = getOrCreateTileBuffersHelper(
    host,
    tileKey,
    mesh,
    surfaceTile,
  );
  if (!gpuResources) {
    return null;
  }
  const wireIB = getOrCreateWireframeIndicesHelper(host, tileKey, mesh);
  if (!wireIB) {
    return null;
  }
  const pipeline = selectWireframePipelineHelper(
    host,
    gpuResources.isQuantized,
    gpuResources.hasNormals,
    gpuResources.hasWebMercatorT,
    gpuResources.strideBytes,
    gpuResources.hasGeodeticSurfaceNormals,
  );
  if (!pipeline) {
    return null;
  }
  return { device, mesh, gpuResources, wireIB, pipeline };
}

export function finishWireframeTileCommands(
  host: GlobeCaptureAndWireframeHost,
  prepared: PreparedWireframeTilePass,
  tile: {
    level: number;
    x: number;
    y: number;
    rectangle: CesiumRectangle;
    boundingVolume?: CesiumBoundingSphere;
  },
  surfaceTile: CesiumGlobeSurfaceTile,
  tileProvider: CesiumGlobeTileProvider,
  frameState: CesiumFrameState,
  uniformState: CesiumUniformState,
): TileDrawDescriptor[] {
  const { device, mesh, gpuResources, wireIB, pipeline } = prepared;
  const wireLayers = collectFirstPassReadyLayers(
    surfaceTile,
    host._imagerySlotCount,
  );
  const cameraUB = createCameraUniformBufferHelper(
    host,
    device,
    uniformState,
    surfaceTile,
    tileProvider,
    mesh,
    frameState,
    tile,
  );
  const tileUB = createTileUniformBufferHelper(
    host,
    device,
    surfaceTile,
    tileProvider,
    frameState,
    tile,
    wireLayers,
    false,
  );
  const eclipseUB = host._eclipseUniforms.prepare(device, frameState);
  const bg0 = host._getOrCreateBindGroup0(device, cameraUB, tileUB, eclipseUB);
  const bindGroup1 = host._createTextureBindGroup(device, wireLayers);
  const bindGroup2 = host._createWaterOceanBindGroup(
    device,
    surfaceTile,
    tileProvider,
    tile,
  );

  return [
    {
      pipeline,
      bindGroups: [
        bg0.bindGroup,
        bindGroup1,
        bindGroup2,
        host._placeholderEffectsBG!,
      ],
      bindGroup0DynamicOffsets: bg0.dynamicOffsets,
      vertexBuffer: gpuResources.vertexBuffer,
      indexBuffer: wireIB.buffer,
      indexCount: wireIB.count,
      indexFormat: wireIB.format,
      boundingVolume:
        (tile.boundingVolume as CesiumBoundingSphere | undefined) ||
        surfaceTile.boundingSphere3D,
      isSubsequentPass: false,
      shadowCastBindGroupCacheHost: gpuResources,
    },
  ];
}

export function buildCaptureTileCommands(
  host: GlobeCaptureAndWireframeHost,
  tile: {
    level: number;
    x: number;
    y: number;
    rectangle: CesiumRectangle;
    boundingVolume?: CesiumBoundingSphere;
  },
  surfaceTile: CesiumGlobeSurfaceTile,
  tileProvider: CesiumGlobeTileProvider,
  frameState: CesiumFrameState,
  uniformState: CesiumUniformState,
  faceFormat: GPUTextureFormat,
): TileDrawDescriptor[] | null {
  const device = host._device;
  if (!device) {
    return null;
  }
  if (!host._centralPipelineCache) {
    host._centralPipelineCache =
      (
        frameState.context as unknown as {
          webgpuPipelineCache?: WebGPURenderPipelineCache | null;
        }
      ).webgpuPipelineCache ?? null;
  }
  host._tickOceanTier(tileProvider, frameState, uniformState);

  const mesh = surfaceTile.renderedMesh || surfaceTile.mesh;
  if (!mesh) {
    return null;
  }

  host._bindGroupCache.beginFrame(frameState.frameNumber ?? 0);
  const tileKey = getTileKeyHelper(tile);
  const gpuResources = getOrCreateTileBuffersHelper(
    host,
    tileKey,
    mesh,
    surfaceTile,
  );
  if (!gpuResources) {
    return null;
  }

  const pipeline = selectCapturePipelineHelper(
    host,
    gpuResources.isQuantized,
    gpuResources.hasNormals,
    gpuResources.hasWebMercatorT,
    gpuResources.strideBytes,
    faceFormat,
    gpuResources.hasGeodeticSurfaceNormals,
  );
  if (!pipeline) {
    return null;
  }

  const captureLayers = collectFirstPassReadyLayers(
    surfaceTile,
    host._imagerySlotCount,
  );
  const cameraUB = createCameraUniformBufferHelper(
    host,
    device,
    uniformState,
    surfaceTile,
    tileProvider,
    mesh,
    frameState,
    tile,
  );
  const tileUB = createTileUniformBufferHelper(
    host,
    device,
    surfaceTile,
    tileProvider,
    frameState,
    tile,
    captureLayers,
    false,
  );
  const eclipseUB = host._eclipseUniforms.prepare(device, frameState);
  const bg0 = host._getOrCreateBindGroup0(device, cameraUB, tileUB, eclipseUB);
  const bindGroup1 = host._createTextureBindGroup(device, captureLayers);
  const bindGroup2 = host._createWaterOceanBindGroup(
    device,
    surfaceTile,
    tileProvider,
    tile,
  );

  return [
    {
      pipeline,
      bindGroups: [
        bg0.bindGroup,
        bindGroup1,
        bindGroup2,
        host._placeholderEffectsBG!,
      ],
      bindGroup0DynamicOffsets: bg0.dynamicOffsets,
      vertexBuffer: gpuResources.vertexBuffer,
      indexBuffer: gpuResources.indexBuffer,
      indexCount: gpuResources.indexCount,
      indexFormat: gpuResources.indexFormat,
      boundingVolume:
        (tile.boundingVolume as CesiumBoundingSphere | undefined) ||
        surfaceTile.boundingSphere3D,
      isSubsequentPass: false,
    },
  ];
}

/**
 * The commands that draw one tile into a capture face: none before the
 * renderer is initialized; otherwise under the current log-depth state.
 */
export function getOrCreateGlobeCaptureTileCommands(
  this: GlobeCaptureAndWireframeHost & { _logDepthEnabled: boolean },
  tile: Parameters<typeof buildCaptureTileCommands>[1],
  surfaceTile: CesiumGlobeSurfaceTile,
  tileProvider: CesiumGlobeTileProvider,
  frameState: CesiumFrameState,
  uniformState: CesiumUniformState,
  faceFormat: GPUTextureFormat,
): TileDrawDescriptor[] | null {
  if (!this._isInitialized || !this._device) {
    return null;
  }
  this._logDepthEnabled = isWebGPULogDepthActive(
    frameState.context,
    frameState,
  );
  return buildCaptureTileCommands(
    this,
    tile,
    surfaceTile,
    tileProvider,
    frameState,
    uniformState,
    faceFormat,
  );
}
