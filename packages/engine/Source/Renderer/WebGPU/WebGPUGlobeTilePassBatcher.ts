/// <reference types="@webgpu/types" />
import type { WebGPUGlobeBindGroupCache } from "./WebGPUGlobeBindGroupCache.js";
import type { WebGPUGlobeEclipseUniforms } from "./WebGPUGlobeEclipseUniforms.js";
import type { MaterialPipelineCacheEntry } from "./WebGPUGlobeMaterial.js";
import {
  createCameraUniformBuffer as createCameraUniformBufferHelper,
  type CameraUBHost,
} from "./WebGPUGlobeSurfaceCameraUB.js";
import type { GlobeOceanTierTransition } from "./WebGPUGlobeSurfaceOceanTiers.js";
import {
  listGlobePipelineVariants,
  type GlobePipelineVariantInfo,
  type GlobePipelineVariantKind,
} from "./WebGPUGlobeSurfacePipelineKey.js";
import {
  selectDebugFragmentPipeline as selectDebugFragmentPipelineHelper,
  selectOpaqueBackFacePipeline as selectOpaqueBackFacePipelineHelper,
  selectPickPipeline as selectPickPipelineHelper,
  selectPipeline as selectPipelineHelper,
  selectTranslucentBackFacePipeline as selectTranslucentBackFacePipelineHelper,
  type PipelineHost,
} from "./WebGPUGlobeSurfacePipelines.js";
import type { ImageryRealizationContext } from "./WebGPUGlobeSurfaceTextures.js";
import {
  getOrCreateTileBuffers as getOrCreateTileBuffersHelper,
  getTileKey as getTileKeyHelper,
} from "./WebGPUGlobeSurfaceTileBuffers.js";
import {
  createTileUniformBuffer as createTileUniformBufferHelper,
  type TileUBHost,
} from "./WebGPUGlobeSurfaceTileUB.js";
import {
  DebugFragmentMode,
  type GlobePipelineEntry,
  type TileDrawDescriptor,
  type TileGPUResources,
  type WebGPUGlobeLogicalCounters,
} from "./WebGPUGlobeSurfaceTypes.js";
import { shouldRetainSubmergedOceanSkirts } from "./WebGPUGlobeSurfaceWaterUB.js";
import {
  getOrCreateWireframeIndices as getOrCreateWireframeIndicesHelper,
  selectWireframePipeline as selectWireframePipelineHelper,
  type WireframeHost,
} from "./WebGPUGlobeSurfaceWireframe.js";
import { WebGPUPrimitiveIndexUtils } from "./WebGPUPrimitiveIndexUtils.js";
import type { WebGPURenderPipelineCache } from "./WebGPURenderPipelineCache.js";
import { WebGPUSharedImageryRealizations } from "./WebGPUSharedImageryRealizations.js";

export interface GlobeTilePassBatcherHost
  extends CameraUBHost, TileUBHost, WireframeHost, PipelineHost {
  _device: GPUDevice | null;
  _sampler: GPUSampler | null;
  _canvasFormat: GPUTextureFormat;
  _pickFormat: GPUTextureFormat;
  _sampleCount: number;
  _enhancedOceanEnabled: boolean;
  _imagerySlotCount: number;
  _scenePipelineFormatGeneration: number;
  _lastRealizationSweepFrame: number;
  _lastProbeFlag: boolean;
  _diagTileCount: number;
  _lastOverflowWarnTime: number;
  _cloudShadowView: GPUTextureView | null;
  _cloudShadowSampler: GPUSampler | null;
  _centralPipelineCache: WebGPURenderPipelineCache | null;
  _sharedImageryRealizations: WebGPUSharedImageryRealizations | null;
  _webgpuContext: ImageryRealizationContext | null;
  _logicalCounters: WebGPUGlobeLogicalCounters | null;
  _pipelineCache: Map<string, GlobePipelineEntry>;
  _fallbackPipelineCache: Map<string, GPURenderPipeline>;
  _wireframePipelineCache: Map<string, GlobePipelineEntry>;
  _debugFragmentPipelineCache: Map<string, GlobePipelineEntry>;
  _materialPipelineCache: Map<string, MaterialPipelineCacheEntry>;
  _tileBufferCache: Map<string, TileGPUResources>;
  _bindGroupCache: WebGPUGlobeBindGroupCache;
  _eclipseUniforms: WebGPUGlobeEclipseUniforms;
  _oceanTier: GlobeOceanTierTransition;
}

export interface GlobeTileHandle {
  level: number;
  x: number;
  y: number;
  rectangle: CesiumRectangle;
  boundingVolume?: CesiumBoundingSphere;
}

export interface PreparedGlobeTileInputs {
  mesh: CesiumTerrainMesh;
  tileKey: string;
  gpuResources: TileGPUResources;
  readyLayers: CesiumTileImagery[];
  imagerySlots: number;
  totalLayers: number;
  passCount: number;
  eclipseUB: { buffer: GPUBuffer; offset: number; size: number };
  flags: GlobeDebugAndCullFlags;
}

export interface GlobeDebugAndCullFlags {
  debugWireframe: boolean;
  debugFragmentMode: DebugFragmentMode;
  cameraUnderground: boolean;
  globeTranslucent: boolean;
  backTranslucent: boolean;
  disableCulling: boolean;
}

export interface PackedGlobePassState {
  cameraUB: { buffer: GPUBuffer; offset: number; size: number };
  tileUB: { buffer: GPUBuffer; offset: number; size: number };
  drawIndexBuffer: GPUBuffer;
  drawIndexCount: number;
  drawIndexFormat: GPUIndexFormat;
}

export function prepareGlobeTileFrameContext(
  this: GlobeTilePassBatcherHost,
  device: GPUDevice,
  frameState: CesiumFrameState,
): void {
  void frameState.context?.uniformAllocator;
  const ctxWithSlotPool = frameState.context as unknown as
    { _globeUniformSlotPoolGeneration?: number } | undefined;
  const activeSlotPool =
    this._tileUniformSlotPoolActive === true ? this._tileUniformSlotPool : null;
  if (ctxWithSlotPool && activeSlotPool) {
    ctxWithSlotPool._globeUniformSlotPoolGeneration =
      activeSlotPool.generation ?? 0;
  } else if (
    ctxWithSlotPool &&
    ctxWithSlotPool._globeUniformSlotPoolGeneration !== undefined
  ) {
    ctxWithSlotPool._globeUniformSlotPoolGeneration = undefined;
  }

  const realizationContext = frameState.context as unknown as
    ImageryRealizationContext | undefined;
  if (
    realizationContext &&
    typeof realizationContext.enqueueTextureMipGeneration === "function"
  ) {
    this._webgpuContext = realizationContext;
    const table = this._sharedImageryRealizations;
    if (table === null || table.device !== device) {
      if (table !== null) {
        table.destroyAll((t) => realizationContext.scheduleTextureDestroy(t));
      }
      this._sharedImageryRealizations = new WebGPUSharedImageryRealizations(
        device,
      );
    }
    const activeTable = this._sharedImageryRealizations;
    if (activeTable) {
      const frameNumber =
        (frameState as unknown as { frameNumber?: number }).frameNumber ?? 0;
      if (this._lastRealizationSweepFrame !== frameNumber) {
        this._lastRealizationSweepFrame = frameNumber;
        const retired = activeTable.sweep((t) =>
          realizationContext.scheduleTextureDestroy(t),
        );
        if (retired > 0 && this._logicalCounters) {
          this._logicalCounters.imageryRealizationRetirements =
            (this._logicalCounters.imageryRealizationRetirements ?? 0) +
            retired;
        }
      }
    }
  }

  const cloudCacheForShadow = (
    frameState.context as unknown as {
      _cloudCache?: {
        shadowActive?: boolean;
        shadowView?: GPUTextureView | null;
        shadowSampler?: GPUSampler | null;
        shadowCascadeActive?: boolean;
        shadowCascadeView?: GPUTextureView | null;
      };
    }
  )?._cloudCache;
  if (
    cloudCacheForShadow?.shadowCascadeActive === true &&
    cloudCacheForShadow.shadowCascadeView
  ) {
    this._cloudShadowView = cloudCacheForShadow.shadowCascadeView;
    this._cloudShadowSampler =
      cloudCacheForShadow.shadowSampler ?? this._sampler;
  } else if (
    cloudCacheForShadow?.shadowActive === true &&
    cloudCacheForShadow.shadowView
  ) {
    this._cloudShadowView = cloudCacheForShadow.shadowView;
    this._cloudShadowSampler =
      cloudCacheForShadow.shadowSampler ?? this._sampler;
  } else {
    this._cloudShadowView = null;
    this._cloudShadowSampler = null;
  }

  // Capture the central pipeline cache from the context.
  const ctxExt = frameState.context as unknown as {
    webgpuPipelineCache?: WebGPURenderPipelineCache | null;
    _flushGlobeTileUniformSlots?: (() => void) | null;
  };
  ctxExt._flushGlobeTileUniformSlots = activeSlotPool
    ? () => this._tileUniformSlotPool?.flush()
    : null;
  if (!this._centralPipelineCache) {
    this._centralPipelineCache = ctxExt.webgpuPipelineCache ?? null;
  }

  const ctxGen =
    (
      frameState.context as unknown as {
        _scenePipelineFormatGeneration?: number;
        scenePipelineFormat?: GPUTextureFormat;
      }
    )._scenePipelineFormatGeneration ?? 0;
  if (this._scenePipelineFormatGeneration !== ctxGen) {
    this._scenePipelineFormatGeneration = ctxGen;
    const newFormat =
      (
        frameState.context as unknown as {
          scenePipelineFormat?: GPUTextureFormat;
        }
      ).scenePipelineFormat ?? this._canvasFormat;
    this._canvasFormat = newFormat;
    this._pickFormat =
      (
        frameState.context as unknown as {
          pickPipelineFormat?: GPUTextureFormat;
        }
      ).pickPipelineFormat ?? "rgba8unorm";
    this._sampleCount =
      (frameState.context as unknown as { _msaaSamples?: number })
        ._msaaSamples ?? 1;
    this._pipelineCache.clear();
    this._oceanTier.invalidate();
    this._fallbackPipelineCache.clear();
    this._wireframePipelineCache.clear();
    this._debugFragmentPipelineCache.clear();
    this._materialPipelineCache.clear();
  }
}

export function collectReadyTileImageryLayers(
  surfaceTile: CesiumGlobeSurfaceTile,
  logicalCounters: WebGPUGlobeLogicalCounters | null,
): CesiumTileImagery[] {
  const imageryCollection = surfaceTile.imagery;
  const readyLayers: CesiumTileImagery[] = [];
  if (logicalCounters) {
    logicalCounters.readyLayerArrays =
      (logicalCounters.readyLayerArrays ?? 0) + 1;
  }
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
  if (logicalCounters) {
    logicalCounters.readyLayers =
      (logicalCounters.readyLayers ?? 0) + readyLayers.length;
    logicalCounters.commandArrays = (logicalCounters.commandArrays ?? 0) + 1;
  }
  return readyLayers;
}

export function logGlobeImageryProbeDiagnostic(
  host: GlobeTilePassBatcherHost,
  frameState: CesiumFrameState,
  tile: {
    level: number;
    rectangle: CesiumRectangle;
  },
  tileKey: string,
  mesh: CesiumTerrainMesh,
  gpuResources: TileGPUResources,
  imageryCollection: CesiumTileImagery[] | undefined,
  readyLayers: CesiumTileImagery[],
): void {
  const probeOn = frameState.debugShowImageryProbe === true;
  if (probeOn && !host._lastProbeFlag) {
    host._diagTileCount = 0;
  }
  host._lastProbeFlag = probeOn;
  if (probeOn) {
    host._diagTileCount++;
  }
  //>>includeStart('debug', pragmas.debug);
  if (probeOn && host._diagTileCount <= 4) {
    const imgLen = imageryCollection ? imageryCollection.length : 0;
    const totalLayers = readyLayers.length;
    const rect = tile.rectangle;
    const latInfo = rect
      ? `lat=[${((rect.south * 180) / Math.PI).toFixed(1)},${((rect.north * 180) / Math.PI).toFixed(1)}]`
      : "lat=?";
    console.log(
      `[WebGPU:GlobeTile] tile=${tileKey} lvl=${tile.level} ${latInfo} imagery=${imgLen} ready=${totalLayers} ` +
        `stride=${gpuResources.strideFloats} webMercT=${gpuResources.hasWebMercatorT} ` +
        `hasNormals=${gpuResources.hasNormals} quant=${gpuResources.isQuantized} idxCount=${gpuResources.indexCount}`,
    );
    if (totalLayers > 0) {
      const sample = readyLayers[0];
      const ri = sample?.readyImagery;
      const ts = sample?.textureTranslationAndScale;
      const tcr = sample?.textureCoordinateRectangle;
      console.log(
        `[WebGPU:GlobeTile]   imagery: hasImage=${!!ri?.image} hasWebGPUTex=${!!ri?._webgpuReprojectedTexture} ` +
          `useWebMercT=${sample?.useWebMercatorT} state=${ri?.state}`,
      );
      console.log(
        `[WebGPU:GlobeTile]   transScale: (${ts?.x?.toFixed(4)}, ${ts?.y?.toFixed(4)}, ${ts?.z?.toFixed(4)}, ${ts?.w?.toFixed(4)})` +
          ` texCoordsRect: (${tcr?.x?.toFixed(4)}, ${tcr?.y?.toFixed(4)}, ${tcr?.z?.toFixed(4)}, ${tcr?.w?.toFixed(4)})`,
      );
      const gpuTex = ri?._webgpuReprojectedTexture;
      if (gpuTex) {
        console.log(
          `[WebGPU:GlobeTile]   texture: ${gpuTex.width}x${gpuTex.height} fmt=${gpuTex.format}`,
        );
      }
      const verts = mesh.vertices;
      const stride = gpuResources.strideFloats;
      if (verts && stride >= 6 && !gpuResources.isQuantized) {
        const v0u = verts[4];
        const v0v = verts[5];
        const midIdx = Math.floor(verts.length / stride / 2) * stride;
        const vMu = verts[midIdx + 4];
        const vMv = verts[midIdx + 5];
        const lastIdx = (Math.floor(verts.length / stride) - 1) * stride;
        const vLu = verts[lastIdx + 4];
        const vLv = verts[lastIdx + 5];
        console.log(
          `[WebGPU:GlobeTile]   vertUV: first=(${v0u?.toFixed(4)}, ${v0v?.toFixed(4)}) ` +
            `mid=(${vMu?.toFixed(4)}, ${vMv?.toFixed(4)}) last=(${vLu?.toFixed(4)}, ${vLv?.toFixed(4)})`,
        );
      }
    } else {
      console.warn(
        `[WebGPU:GlobeTile]   NO READY IMAGERY for tile ${tileKey} ${latInfo}`,
      );
    }
  }
  //>>includeEnd('debug');
}

export function resolveGlobeDebugAndCullFlags(
  device: GPUDevice,
  frameState: CesiumFrameState,
  tileProvider: CesiumGlobeTileProvider,
): GlobeDebugAndCullFlags {
  const debugWireframe = frameState.debugShowGlobeWireframe === true;
  let debugFragmentMode: DebugFragmentMode = DebugFragmentMode.NONE;
  if (
    frameState.debugShowTriangulation === true &&
    WebGPUPrimitiveIndexUtils.isSupported(device)
  ) {
    debugFragmentMode = DebugFragmentMode.TRIANGULATION;
  } else if (frameState.debugShowTerrainLOD === true) {
    debugFragmentMode = DebugFragmentMode.LOD;
  } else if (frameState.debugShowTerrainNormals === true) {
    debugFragmentMode = DebugFragmentMode.NORMAL;
  }

  const cameraUnderground =
    (frameState as unknown as { cameraUnderground?: boolean })
      .cameraUnderground === true;
  const globeTranslucent =
    (
      frameState as unknown as {
        globeTranslucencyState?: { translucent?: boolean };
      }
    ).globeTranslucencyState?.translucent === true;
  const backTranslucent =
    (
      frameState as unknown as {
        globeTranslucencyState?: { _backFaceTranslucent?: boolean };
      }
    ).globeTranslucencyState?._backFaceTranslucent === true;
  const providerCullEnabled =
    (tileProvider as unknown as { backFaceCulling?: boolean })
      .backFaceCulling !== false;
  const disableCulling = !providerCullEnabled || cameraUnderground;

  return {
    debugWireframe,
    debugFragmentMode,
    cameraUnderground,
    globeTranslucent,
    backTranslucent,
    disableCulling,
  };
}

export function resolvePassUseClipDistances(
  frameState: CesiumFrameState,
  tileProvider: CesiumGlobeTileProvider,
): boolean {
  const ctx = frameState?.context;
  const cp = tileProvider?.clippingPlanes;
  const isScene3D = (frameState?.mode ?? 3) >= 2.5;
  return (
    !!(ctx && ctx.useHardwareClipDistances) &&
    !!(cp && cp.length > 0) &&
    isScene3D &&
    !!cp.unionClippingRegions
  );
}

export function packGlobeTilePassUniformsAndIndexState(
  host: GlobeTilePassBatcherHost,
  device: GPUDevice,
  tile: {
    level: number;
    x: number;
    y: number;
    rectangle: CesiumRectangle;
    boundingVolume?: CesiumBoundingSphere;
  },
  tileKey: string,
  surfaceTile: CesiumGlobeSurfaceTile,
  tileProvider: CesiumGlobeTileProvider,
  mesh: CesiumTerrainMesh,
  gpuResources: TileGPUResources,
  frameState: CesiumFrameState,
  uniformState: CesiumUniformState,
  passLayers: CesiumTileImagery[],
  isSubsequentPass: boolean,
  debugWireframe: boolean,
  cameraUnderground: boolean,
  globeTranslucent: boolean,
): PackedGlobePassState {
  const slotKey = `${tileKey}:p${isSubsequentPass ? 1 : 0}`;
  const cameraUB = createCameraUniformBufferHelper(
    host,
    device,
    uniformState,
    surfaceTile,
    tileProvider,
    mesh,
    frameState,
    tile,
    slotKey,
  );
  const tileUB = createTileUniformBufferHelper(
    host,
    device,
    surfaceTile,
    tileProvider,
    frameState,
    tile,
    passLayers,
    isSubsequentPass,
    slotKey,
  );
  const logicalCounters = host._logicalCounters;
  if (logicalCounters) {
    logicalCounters.cameraUniformPacks =
      (logicalCounters.cameraUniformPacks ?? 0) + 1;
    logicalCounters.cameraUniformLogicalBytes =
      (logicalCounters.cameraUniformLogicalBytes ?? 0) + cameraUB.size;
    logicalCounters.cameraUniformAlignedBytes =
      (logicalCounters.cameraUniformAlignedBytes ?? 0) +
      Math.ceil(cameraUB.size / 256) * 256;
    logicalCounters.tileUniformPacks =
      (logicalCounters.tileUniformPacks ?? 0) + 1;
    logicalCounters.tileUniformLogicalBytes =
      (logicalCounters.tileUniformLogicalBytes ?? 0) + tileUB.size;
    logicalCounters.tileUniformAlignedBytes =
      (logicalCounters.tileUniformAlignedBytes ?? 0) +
      Math.ceil(tileUB.size / 256) * 256;
  }

  let drawIndexBuffer = gpuResources.indexBuffer;
  let drawIndexCount = gpuResources.indexCount;
  let drawIndexFormat = gpuResources.indexFormat;
  if (debugWireframe && !isSubsequentPass) {
    const wire = getOrCreateWireframeIndicesHelper(host, tileKey, mesh);
    if (wire) {
      drawIndexBuffer = wire.buffer;
      drawIndexCount = wire.count;
      drawIndexFormat = wire.format;
    }
  }

  const bytesPerIndex = drawIndexFormat === "uint32" ? 4 : 2;
  const maxIndicesInBuffer = Math.floor(drawIndexBuffer.size / bytesPerIndex);
  if (drawIndexCount > maxIndicesInBuffer) {
    const now = performance.now();
    if (
      !host._lastOverflowWarnTime ||
      now - host._lastOverflowWarnTime > 5000
    ) {
      host._lastOverflowWarnTime = now;
      console.error(
        `[CesiumJS:WebGPU] INDEX OVERFLOW — tile=${tileKey} ` +
          `indexCount=${drawIndexCount} maxInBuffer=${maxIndicesInBuffer} ` +
          `bufSize=${drawIndexBuffer.size} format=${drawIndexFormat}. ` +
          `Clamped to prevent command buffer invalidation. ` +
          `This causes visible gaps in the globe.`,
      );
    }
    drawIndexCount = maxIndicesInBuffer;
  }

  const retainSubmergedSkirts = shouldRetainSubmergedOceanSkirts(
    host,
    tileProvider,
    uniformState,
    frameState,
    surfaceTile,
  );
  const showSkirts =
    (tileProvider as unknown as { showSkirts?: boolean }).showSkirts !==
      false &&
    (!cameraUnderground || retainSubmergedSkirts) &&
    !globeTranslucent;
  if (!showSkirts && (!debugWireframe || isSubsequentPass)) {
    const noSkirtCount = mesh.indexCountWithoutSkirts;
    if (typeof noSkirtCount === "number" && noSkirtCount > 0) {
      drawIndexCount = Math.min(drawIndexCount, noSkirtCount);
    }
  }

  return {
    cameraUB,
    tileUB,
    drawIndexBuffer,
    drawIndexCount,
    drawIndexFormat,
  };
}

export function buildGlobeTileDrawDescriptor(
  pipeline: GPURenderPipeline,
  pickPipeline: GPURenderPipeline | null | undefined,
  bindGroups: [GPUBindGroup, GPUBindGroup, GPUBindGroup, GPUBindGroup],
  bindGroup0DynamicOffsets: number[],
  gpuResources: TileGPUResources,
  drawState: PackedGlobePassState,
  tile: { boundingVolume?: CesiumBoundingSphere },
  surfaceTile: CesiumGlobeSurfaceTile,
  isSubsequentPass: boolean,
): TileDrawDescriptor {
  const descriptor: TileDrawDescriptor = {
    pipeline,
    bindGroups,
    bindGroup0DynamicOffsets,
    vertexBuffer: gpuResources.vertexBuffer,
    indexBuffer: drawState.drawIndexBuffer,
    indexCount: drawState.drawIndexCount,
    indexFormat: drawState.drawIndexFormat,
    boundingVolume:
      (tile.boundingVolume as CesiumBoundingSphere | undefined) ||
      surfaceTile.boundingSphere3D,
    isSubsequentPass,
    isQuantized: gpuResources.isQuantized,
    shadowCastTerrainUB: gpuResources.shadowCastUB,
    hasGeodeticSurfaceNormals: gpuResources.hasGeodeticSurfaceNormals,
    strideBytes: gpuResources.strideBytes,
    shadowCastBindGroupCacheHost: gpuResources,
  };
  if (pickPipeline !== undefined) {
    descriptor.pickPipeline = pickPipeline;
  }
  return descriptor;
}

export interface SelectedGlobePassBasePipelines {
  pipeline: GPURenderPipeline | null;
  productionPipeline: GPURenderPipeline | null;
  debugPipeline: GPURenderPipeline | null;
  drewDebugView: boolean;
}

export function selectGlobePassBasePipelines(
  host: GlobeTilePassBatcherHost,
  gpuResources: TileGPUResources,
  isSubsequentPass: boolean,
  globeTranslucent: boolean,
  useClipDistances: boolean,
  disableCulling: boolean,
  debugWireframe: boolean,
  debugFragmentMode: DebugFragmentMode,
  warmQuantizedStride16: boolean = false,
): SelectedGlobePassBasePipelines {
  const wireframePass = debugWireframe && !isSubsequentPass;
  const productionPipeline = !wireframePass
    ? selectPipelineHelper(
        host,
        gpuResources.isQuantized,
        gpuResources.hasNormals,
        gpuResources.hasWebMercatorT,
        isSubsequentPass || globeTranslucent,
        gpuResources.strideBytes,
        useClipDistances,
        gpuResources.hasGeodeticSurfaceNormals,
        disableCulling,
      )
    : null;
  if (
    warmQuantizedStride16 &&
    !wireframePass &&
    !gpuResources.isQuantized &&
    !isSubsequentPass &&
    !globeTranslucent &&
    gpuResources.hasWebMercatorT
  ) {
    // Async warm-ahead for level 13+ BITS12 quantized terrain tiles so panning
    // down along coastlines never stalls mid-flight on DXC compilation.
    selectPipelineHelper(
      host,
      true,
      false,
      true,
      false,
      16,
      useClipDistances,
      gpuResources.hasGeodeticSurfaceNormals,
      disableCulling,
    );
  }
  const debugPipeline =
    debugFragmentMode !== DebugFragmentMode.NONE &&
    !isSubsequentPass &&
    !wireframePass
      ? selectDebugFragmentPipelineHelper(
          host,
          debugFragmentMode,
          gpuResources.isQuantized,
          gpuResources.hasNormals,
          gpuResources.hasWebMercatorT,
          false,
          gpuResources.strideBytes,
          gpuResources.hasGeodeticSurfaceNormals,
        )
      : null;
  if (wireframePass) {
    return {
      pipeline: selectWireframePipelineHelper(
        host,
        gpuResources.isQuantized,
        gpuResources.hasNormals,
        gpuResources.hasWebMercatorT,
        gpuResources.strideBytes,
        gpuResources.hasGeodeticSurfaceNormals,
      ),
      productionPipeline,
      debugPipeline,
      drewDebugView: false,
    };
  }
  if (debugPipeline) {
    return {
      pipeline: debugPipeline,
      productionPipeline,
      debugPipeline,
      drewDebugView: true,
    };
  }
  return {
    pipeline: productionPipeline,
    productionPipeline,
    debugPipeline,
    drewDebugView: false,
  };
}

export function appendGlobeTranslucentBackCommand(
  host: GlobeTilePassBatcherHost,
  commands: TileDrawDescriptor[],
  debugPipeline: GPURenderPipeline | null,
  bindGroups: [GPUBindGroup, GPUBindGroup, GPUBindGroup, GPUBindGroup],
  bindGroup0DynamicOffsets: number[],
  gpuResources: TileGPUResources,
  drawState: PackedGlobePassState,
  tile: { boundingVolume?: CesiumBoundingSphere },
  surfaceTile: CesiumGlobeSurfaceTile,
  useClipDistances: boolean,
): void {
  const translucentBackPipeline = selectTranslucentBackFacePipelineHelper(
    host,
    gpuResources.isQuantized,
    gpuResources.hasNormals,
    gpuResources.hasWebMercatorT,
    gpuResources.strideBytes,
    useClipDistances,
    gpuResources.hasGeodeticSurfaceNormals,
  );
  if (translucentBackPipeline && debugPipeline === null) {
    commands.push(
      buildGlobeTileDrawDescriptor(
        translucentBackPipeline,
        undefined,
        bindGroups,
        bindGroup0DynamicOffsets,
        gpuResources,
        drawState,
        tile,
        surfaceTile,
        false,
      ),
    );
  }
}

export function appendGlobeOpaqueBackCommand(
  host: GlobeTilePassBatcherHost,
  commands: TileDrawDescriptor[],
  debugPipeline: GPURenderPipeline | null,
  bindGroups: [GPUBindGroup, GPUBindGroup, GPUBindGroup, GPUBindGroup],
  bindGroup0DynamicOffsets: number[],
  gpuResources: TileGPUResources,
  drawState: PackedGlobePassState,
  tile: { boundingVolume?: CesiumBoundingSphere },
  surfaceTile: CesiumGlobeSurfaceTile,
  useClipDistances: boolean,
): void {
  const opaqueBackPipeline = selectOpaqueBackFacePipelineHelper(
    host,
    gpuResources.isQuantized,
    gpuResources.hasNormals,
    gpuResources.hasWebMercatorT,
    gpuResources.strideBytes,
    useClipDistances,
    gpuResources.hasGeodeticSurfaceNormals,
  );
  if (opaqueBackPipeline && debugPipeline === null) {
    commands.push(
      buildGlobeTileDrawDescriptor(
        opaqueBackPipeline,
        undefined,
        bindGroups,
        bindGroup0DynamicOffsets,
        gpuResources,
        drawState,
        tile,
        surfaceTile,
        false,
      ),
    );
  }
}

export function appendGlobePrimaryPassCommand(
  host: GlobeTilePassBatcherHost,
  commands: TileDrawDescriptor[],
  pipeline: GPURenderPipeline,
  bindGroups: [GPUBindGroup, GPUBindGroup, GPUBindGroup, GPUBindGroup],
  bindGroup0DynamicOffsets: number[],
  gpuResources: TileGPUResources,
  drawState: PackedGlobePassState,
  tile: { boundingVolume?: CesiumBoundingSphere },
  surfaceTile: CesiumGlobeSurfaceTile,
  isSubsequentPass: boolean,
  useClipDistances: boolean,
): void {
  const pickPipeline = !isSubsequentPass
    ? selectPickPipelineHelper(
        host,
        gpuResources.isQuantized,
        gpuResources.hasNormals,
        gpuResources.hasWebMercatorT,
        gpuResources.strideBytes,
        useClipDistances,
        gpuResources.hasGeodeticSurfaceNormals,
      )
    : null;
  commands.push(
    buildGlobeTileDrawDescriptor(
      pipeline,
      pickPipeline,
      bindGroups,
      bindGroup0DynamicOffsets,
      gpuResources,
      drawState,
      tile,
      surfaceTile,
      isSubsequentPass,
    ),
  );
}

export function listAllGlobeRendererPipelineVariants(
  host: GlobeTilePassBatcherHost,
  kind?: GlobePipelineVariantKind,
): GlobePipelineVariantInfo[] {
  const rows = [
    ...listGlobePipelineVariants(host._pipelineCache, "pipeline"),
    ...listGlobePipelineVariants(host._capturePipelineCache, "capture"),
    ...listGlobePipelineVariants(
      host._debugFragmentPipelineCache,
      "debugFragment",
    ),
    ...listGlobePipelineVariants(host._wireframePipelineCache, "wireframe"),
  ];
  if (kind === undefined) {
    return rows;
  }
  return rows.filter((row) => row.fields?.kind === kind);
}

export function prepareGlobeTileMeshAndInputs(
  host: GlobeTilePassBatcherHost,
  device: GPUDevice,
  tile: GlobeTileHandle,
  surfaceTile: CesiumGlobeSurfaceTile,
  tileProvider: CesiumGlobeTileProvider,
  frameState: CesiumFrameState,
): PreparedGlobeTileInputs | null {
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
  const logicalCounters = host._logicalCounters;
  const readyLayers = collectReadyTileImageryLayers(
    surfaceTile,
    logicalCounters,
  );
  const imagerySlots = host._imagerySlotCount;
  const totalLayers = readyLayers.length;
  const passCount = Math.max(1, Math.ceil(totalLayers / imagerySlots));
  logGlobeImageryProbeDiagnostic(
    host,
    frameState,
    tile,
    tileKey,
    mesh,
    gpuResources,
    surfaceTile.imagery,
    readyLayers,
  );
  const flags = resolveGlobeDebugAndCullFlags(device, frameState, tileProvider);
  const eclipseUB = host._eclipseUniforms.prepare(device, frameState);
  return {
    mesh,
    tileKey,
    gpuResources,
    readyLayers,
    imagerySlots,
    totalLayers,
    passCount,
    eclipseUB,
    flags,
  };
}

export function extractFirstTileCommandDescriptor(
  commands: TileDrawDescriptor[] | null,
): TileDrawDescriptor | null {
  if (!commands || commands.length === 0) {
    return null;
  }
  const cmd = commands[0];
  return {
    pipeline: cmd.pipeline,
    bindGroups: cmd.bindGroups,
    bindGroup0DynamicOffsets: cmd.bindGroup0DynamicOffsets,
    vertexBuffer: cmd.vertexBuffer,
    indexBuffer: cmd.indexBuffer,
    indexCount: cmd.indexCount,
    indexFormat: cmd.indexFormat,
    boundingVolume: cmd.boundingVolume,
    isSubsequentPass: false,
  };
}

export function finalizeGlobeTileCommands(
  commands: TileDrawDescriptor[],
  deferredPasses: number,
  frameState: CesiumFrameState,
  logicalCounters: WebGPUGlobeLogicalCounters | null,
): TileDrawDescriptor[] | null {
  if (logicalCounters) {
    logicalCounters.passDescriptors =
      (logicalCounters.passDescriptors ?? 0) + commands.length;
  }
  if (deferredPasses > 0 && commands.length > 0) {
    const fs = frameState as unknown as { commandsDeferred?: number };
    fs.commandsDeferred = (fs.commandsDeferred ?? 0) + deferredPasses;
  }
  return commands.length > 0 ? commands : null;
}
