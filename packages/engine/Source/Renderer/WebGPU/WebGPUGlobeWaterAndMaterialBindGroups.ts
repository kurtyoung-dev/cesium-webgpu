/// <reference types="@webgpu/types" />
import type { WebGPUGlobeBindGroupCache } from "./WebGPUGlobeBindGroupCache.js";
import {
  aggregateCompositeUniforms,
  assembleMaterialWGSLSource,
  buildMaterialPrelude,
  packMaterialUBO,
  resolveMaterialTextureView,
  rewriteMaterialBody,
  type MaterialPipelineCacheEntry,
} from "./WebGPUGlobeMaterial.js";
import { buildGlobePipelineCacheKey } from "./WebGPUGlobeSurfacePipelineKey.js";
import { noteGlobeDepthPipeline } from "./WebGPUGlobeSurfaceOceanTiers.js";
import { descriptorToGPU } from "./WebGPUGlobeSurfacePipelines.js";
import type { WebGPURenderPipelineDescriptor } from "./WebGPURenderPipelineCache.js";
import type { GPUBufferSlice } from "./WebGPUSharedTypes.js";
import {
  getOrCreateImageryTexture as getOrCreateImageryTextureHelper,
  uploadImageSource as uploadImageSourceHelper,
  type ImageryRealizationContext,
} from "./WebGPUGlobeSurfaceTextures.js";
import {
  TOROIDAL_CLIPMAP_UNIFORM_BYTES,
  type ImageryGPUTexture,
  type TileDrawDescriptor,
  type TileGPUResources,
  type WebGPUGlobeLogicalCounters,
} from "./WebGPUGlobeSurfaceTypes.js";
import {
  appendGlobeOpaqueBackCommand,
  appendGlobePrimaryPassCommand,
  appendGlobeTranslucentBackCommand,
  buildGlobeTileDrawDescriptor,
  packGlobeTilePassUniformsAndIndexState,
  type GlobeTileHandle,
  type GlobeTilePassBatcherHost,
  type PackedGlobePassState,
} from "./WebGPUGlobeTilePassBatcher.js";
import type { WebGPUGlobeEclipseUniforms } from "./WebGPUGlobeEclipseUniforms.js";
import {
  createToroidalGroup2BindGroup,
  packToroidalClipmapUniformFloats,
  type ToroidalClipmapRendererHost,
} from "./WebGPUGlobeToroidalClipmap.js";
import {
  HYDRO_FLOW_MIN_BINDING_BYTES,
  syncHydroFlowGpuBuffer,
} from "./WebGPUHydroFlowBuffer.js";
import { getOrCreateWaterMaskTexture as getOrCreateWaterMaskTextureHelper } from "./WebGPUGlobeSurfaceWaterMasks.js";
import {
  resolveVectorTileBuffer,
  VECTOR_TILE_PLACEHOLDER_BYTES,
} from "./WebGPUVectorTileResources.js";
import type { WebGPUSharedImageryRealizations } from "./WebGPUSharedImageryRealizations.js";
import { gpuData } from "./webgpuTypeHelpers.js";

export interface GlobeWaterMaterialBindGroupHost extends ToroidalClipmapRendererHost {
  _device: GPUDevice | null;
  _imagerySlotCount: number;
  _sampler: GPUSampler | null;
  _waterMaskSampler: GPUSampler | null;
  _oceanNormalSampler: GPUSampler | null;
  _bindGroupLayout1: GPUBindGroupLayout | null;
  _bindGroupLayout2: GPUBindGroupLayout | null;
  _placeholderView: GPUTextureView | null;
  _noWaterMaskTexture: GPUTexture | null;
  _noWaterMaskView: GPUTextureView | null;
  _bindGroupCache: WebGPUGlobeBindGroupCache;
  _imageryTextureCache: Map<string, ImageryGPUTexture>;
  _waterMaskTextureCache: Map<string, ImageryGPUTexture>;
  _sharedImageryRealizations: WebGPUSharedImageryRealizations | null;
  _webgpuContext: ImageryRealizationContext | null;
  _logicalCounters: WebGPUGlobeLogicalCounters | null;
  _oceanNormalMapCache: Map<string, ImageryGPUTexture>;
  _oceanNormalMapSource: unknown;
  _oceanNormalMapView: GPUTextureView | null;
  _placeholderMaterialUBO: GPUBuffer | null;
  _placeholderVectorBuffer: GPUBuffer | null;
  _materialTextureCache: Map<string, { source: unknown; view: GPUTextureView }>;
  _cloudShadowView: GPUTextureView | null;
  _cloudShadowSampler: GPUSampler | null;
  _toroidalClipmapEnabled: boolean;
  _enhancedOceanEnabled: boolean;
  _toroidalUniformScratch: Float32Array;
  _toroidalFallbackTileUBOs: WeakMap<object, GPUBuffer>;
  _toroidalNullTileFallbackUBO: GPUBuffer | null;
  _currentFrameState: CesiumFrameState | null;
  _diagShouldLog(): boolean;
}

export type ResolvedGlobeGroup2Result =
  | { kind: "toroidal"; bindGroup: GPUBindGroup }
  | {
      kind: "standard";
      key: string;
      waterMaskView: GPUTextureView;
      normalMapView: GPUTextureView;
      matUBO: GPUBuffer;
      matImage: GPUTextureView;
      matHeights: GPUTextureView;
      cloudShadowView: GPUTextureView;
      cloudShadowSampler: GPUSampler;
      vectorBuffer: GPUBuffer;
      clippingBuffer: GPUBuffer;
      hydroFlowBuffer: GPUBuffer;
    };

/**
 * The material cache key of one material type under one material-lighting
 * state. Each state has its own entry, so the modules and pipelines compiled
 * for one state never serve the other and a run-time flip draws through the
 * other shader on the next frame; flipping back reuses the first entry.
 */
export function globeMaterialEntryKey(
  materialType: string,
  materialLighting: boolean,
): string {
  return materialLighting ? `${materialType}|materialLighting` : materialType;
}

export function ensureGlobeMaterialCacheEntry(
  device: GPUDevice,
  host: {
    _materialPipelineCache: Map<string, MaterialPipelineCacheEntry>;
    _shaderCode: string;
    _globeMaterialLightingEnabled?: boolean;
  },
  material: {
    type: string;
    uniforms: Record<string, unknown>;
    wgslShaderSource: string;
  },
): MaterialPipelineCacheEntry | null {
  const cache = host._materialPipelineCache;
  const shaderCode = host._shaderCode;
  const entryKey = globeMaterialEntryKey(
    material.type,
    host._globeMaterialLightingEnabled === true,
  );
  let entry = cache.get(entryKey);
  if (!entry) {
    const built = buildMaterialPrelude(material as never);
    if (!built) {
      return null;
    }
    const rewritten = rewriteMaterialBody(
      material.wgslShaderSource,
      built.uboLayout,
      built.textureNames,
    );
    const fullSource = assembleMaterialWGSLSource(
      shaderCode,
      built.prelude,
      rewritten,
    );
    const ubo = device.createBuffer({
      label: `Globe material UBO ${material.type}`,
      size: Math.max(16, built.uboSize),
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    entry = {
      wgslSource: fullSource,
      shaderModules: new Map(),
      uboLayout: built.uboLayout,
      uboSize: built.uboSize,
      textureNames: built.textureNames,
      ubo,
      pipelines: new Map(),
    };
    cache.set(entryKey, entry);
  }
  return entry;
}

export function buildGlobeMaterialColorKey(
  host: { _canvasFormat: GPUTextureFormat; _sampleCount: number },
  isQuantized: boolean,
  hasNormals: boolean,
  hasWebMercatorT: boolean,
  isBlend: boolean,
  strideBytes: number,
  disableCulling: boolean,
  defines: number,
): string {
  return buildGlobePipelineCacheKey({
    kind: "color",
    isQuantized,
    hasNormals,
    hasWebMercatorT,
    isBlend,
    strideBytes,
    useClipDistances: false,
    disableCulling,
    defines,
    targetFormat: host._canvasFormat,
    sampleCount: host._sampleCount,
  });
}

export function finalizeMaterialVariantPipeline(
  device: GPUDevice,
  entry: MaterialPipelineCacheEntry,
  geomKey: string,
  descriptor: WebGPURenderPipelineDescriptor,
  module: GPUShaderModule,
  toroidalEnabled: boolean,
  toroidalLayout: GPUPipelineLayout | null,
  standardLayout: GPUPipelineLayout,
): GPURenderPipeline {
  descriptor.vertex.module = module;
  if (descriptor.fragment) {
    descriptor.fragment.module = module;
  }
  descriptor.layout =
    toroidalEnabled && toroidalLayout ? toroidalLayout : standardLayout;
  const gpuDesc = descriptorToGPU(descriptor);
  const pipeline = device.createRenderPipeline(gpuDesc);
  entry.pipelines.set(geomKey, pipeline);
  return pipeline;
}

export function uploadGlobeMaterialUBO(
  device: GPUDevice,
  material: { uniforms: Record<string, unknown> },
  entry: MaterialPipelineCacheEntry,
): void {
  const uboData = packMaterialUBO(
    material as never,
    entry.uboLayout,
    entry.uboSize,
  );
  device.queue.writeBuffer(entry.ubo, 0, uboData);
}

export function createGlobeImageryTextureBindGroup(
  host: GlobeWaterMaterialBindGroupHost,
  device: GPUDevice,
  passLayers: CesiumTileImagery[],
): GPUBindGroup {
  const textureViews: GPUTextureView[] = [];
  const imagerySlots = host._imagerySlotCount;

  for (
    let i = 0;
    i < passLayers.length && textureViews.length < imagerySlots;
    i++
  ) {
    const tileImagery = passLayers[i];
    if (!tileImagery || !tileImagery.readyImagery) {
      continue;
    }

    const imagery = tileImagery.readyImagery;
    const result = getOrCreateImageryTextureHelper(host, tileImagery);
    if (result) {
      textureViews.push(result.view);
    } else if (host._diagShouldLog()) {
      //>>includeStart('debug', pragmas.debug);
      console.warn(
        `[WebGPU:GlobeTile] _getOrCreateImageryTexture returned null for imagery`,
        {
          hasImage: !!imagery?.image,
          hasTexture: !!imagery?.texture,
          hasMerc: !!imagery?._webgpuMercatorTexture,
          hasReproj: !!imagery?._webgpuReprojectedTexture,
          texSource: !!(imagery?.texture as CesiumTextureWithSource | undefined)
            ?._source,
        },
      );
      //>>includeEnd('debug');
    }
  }

  while (textureViews.length < imagerySlots) {
    textureViews.push(host._placeholderView!);
  }

  const cache = host._bindGroupCache;
  let key = "1";
  for (let i = 0; i < imagerySlots; i++) {
    key += `|${cache.idOf(textureViews[i])}`;
  }

  return cache.getOrCreate(key, () => {
    const entries: GPUBindGroupEntry[] = [];
    for (let i = 0; i < imagerySlots; i++) {
      entries.push({ binding: i, resource: textureViews[i] });
    }
    entries.push({ binding: 16, resource: host._sampler! });
    return device.createBindGroup({
      layout: host._bindGroupLayout1!,
      entries,
    });
  });
}

export function resolveOrUploadGlobeMaterialTexture(
  host: GlobeWaterMaterialBindGroupHost,
  materialType: string,
  uniformName: string,
  value: unknown,
): GPUTextureView | null {
  if (!value) {
    return null;
  }
  const existingView = resolveMaterialTextureView(value);
  if (existingView) {
    return existingView;
  }

  if (
    !(value instanceof HTMLImageElement) &&
    !(value instanceof HTMLCanvasElement) &&
    !(value instanceof ImageBitmap)
  ) {
    return null;
  }
  const key = `${materialType}|${uniformName}`;
  const cached = host._materialTextureCache.get(key);
  if (cached && cached.source === value) {
    return cached.view;
  }

  const view = uploadImageSourceHelper(
    host,
    value,
    `globeMaterial_${key}`,
    host._imageryTextureCache,
  );
  if (view) {
    host._materialTextureCache.set(key, { source: value, view });
  }
  return view;
}

interface MaterialWithTextures {
  uniforms: Record<string, unknown>;
  _textures?: Record<string, unknown>;
  materials?: Record<string, MaterialWithTextures>;
}

function resolveMaterialTextureCandidate(
  material: MaterialWithTextures,
  uniforms: Record<string, unknown>,
  textureName: string,
): unknown {
  if (material._textures && material._textures[textureName] !== undefined) {
    return material._textures[textureName];
  }
  if (material.materials) {
    for (const subId of Object.keys(material.materials)) {
      const subTex = resolveMaterialTextureCandidate(
        material.materials[subId],
        material.materials[subId].uniforms ?? {},
        textureName,
      );
      if (subTex !== undefined) {
        return subTex;
      }
    }
  }
  return uniforms[textureName];
}

export function resolveGlobeGroup2Resources(
  host: GlobeWaterMaterialBindGroupHost,
  surfaceTile: CesiumGlobeSurfaceTile | null,
  tileProvider: CesiumGlobeTileProvider,
  materialEntry: MaterialPipelineCacheEntry | null,
  material: MaterialWithTextures | null,
  tile?: { rectangle?: CesiumRectangle } | null,
): ResolvedGlobeGroup2Result {
  const device = host._device!;
  let waterMaskView = host._noWaterMaskView!;
  let normalMapView = host._placeholderView!;

  if (surfaceTile) {
    const waterMaskTex = surfaceTile.waterMaskTexture;
    if (waterMaskTex) {
      const wmView = getOrCreateWaterMaskTextureHelper(host, waterMaskTex);
      if (wmView) {
        waterMaskView = wmView;
      }
    }
  }

  const oceanNormalMap = tileProvider?.oceanNormalMap;
  if (oceanNormalMap) {
    const onm = oceanNormalMap as CesiumTextureWithSource;
    const source = onm._webgpuSource ?? onm._source ?? onm.image;
    if (
      source instanceof HTMLImageElement ||
      source instanceof ImageBitmap ||
      source instanceof HTMLCanvasElement
    ) {
      if (host._oceanNormalMapView && host._oceanNormalMapSource === source) {
        normalMapView = host._oceanNormalMapView;
      } else {
        const view = uploadImageSourceHelper(
          host,
          source,
          "oceanNormal",
          host._oceanNormalMapCache,
        );
        if (view) {
          normalMapView = view;
          host._oceanNormalMapSource = source;
          host._oceanNormalMapView = view;
        }
      }
    }
  }

  let matUBO: GPUBuffer;
  let matImage = host._placeholderView!;
  let matHeights = host._placeholderView!;
  if (materialEntry && material) {
    matUBO = materialEntry.ubo;
    const uniforms = aggregateCompositeUniforms(material as never);
    const matType = (material as unknown as { type?: string }).type ?? "?";
    if (materialEntry.textureNames.length > 0) {
      const texName0 = materialEntry.textureNames[0];
      const v = resolveOrUploadGlobeMaterialTexture(
        host,
        matType,
        texName0,
        resolveMaterialTextureCandidate(material, uniforms, texName0),
      );
      if (v) {
        matImage = v;
      }
    }
    if (materialEntry.textureNames.length > 1) {
      const texName1 = materialEntry.textureNames[1];
      const v = resolveOrUploadGlobeMaterialTexture(
        host,
        matType,
        texName1,
        resolveMaterialTextureCandidate(material, uniforms, texName1),
      );
      if (v) {
        matHeights = v;
      }
    }
  } else {
    if (!host._placeholderMaterialUBO) {
      host._placeholderMaterialUBO = device.createBuffer({
        label: "Globe material placeholder UBO",
        size: 16,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
    }
    matUBO = host._placeholderMaterialUBO;
  }

  const cloudShadowView = host._cloudShadowView ?? host._placeholderView!;
  const cloudShadowSampler = host._cloudShadowSampler ?? host._sampler!;

  if (!host._placeholderVectorBuffer) {
    host._placeholderVectorBuffer = device.createBuffer({
      label: "Globe vector tile placeholder",
      // Binding 14 shares these zeros when flow is disabled. An enhanced
      // pipeline can still draw while its classic replacement compiles.
      size: Math.max(
        VECTOR_TILE_PLACEHOLDER_BYTES,
        HYDRO_FLOW_MIN_BINDING_BYTES,
      ),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
  }
  const vectorBuffer = resolveVectorTileBuffer(
    device,
    surfaceTile?.vectorData,
    host._placeholderVectorBuffer,
  );
  const clippingBuffer = resolveVectorTileBuffer(
    device,
    (surfaceTile as { clippingPolygonData?: unknown } | null | undefined)
      ?.clippingPolygonData,
    host._placeholderVectorBuffer,
  );
  // Binding 14 is declared only by the enhanced-ocean shader. With no enabled
  // flow source and the enhanced ocean off, the vector placeholder (sized for
  // the flow binding above) fills the layout slot and no hydro-flow buffer is
  // created.
  const hydroFlowSource = tileProvider?.hydroFlowClipmap;
  const hydroFlowBuffer =
    host._enhancedOceanEnabled ||
    (hydroFlowSource?.enabled === true && !hydroFlowSource.isDestroyed())
      ? syncHydroFlowGpuBuffer(device, hydroFlowSource)
      : host._placeholderVectorBuffer;

  const activeClipmap = tileProvider?.toroidalHydroClipmap;
  if (host._toroidalClipmapEnabled && activeClipmap?.anyRingReady) {
    const mesh = surfaceTile
      ? surfaceTile.renderedMesh || surfaceTile.mesh
      : undefined;
    packToroidalClipmapUniformFloats(
      host._toroidalUniformScratch,
      activeClipmap,
      tile?.rectangle,
      mesh?.vertexCountWithoutSkirts ?? 0,
      tileProvider,
      host._currentFrameState ?? undefined,
    );
    const allocator = (
      host._currentFrameState?.context as
        | {
            uniformAllocator?: {
              allocateAndWrite: (
                data: Float32Array,
                byteLength: number,
              ) => { buffer: GPUBuffer; offset: number } | null;
            };
          }
        | undefined
    )?.uniformAllocator;
    let toroidalSlice = allocator?.allocateAndWrite(
      host._toroidalUniformScratch,
      TOROIDAL_CLIPMAP_UNIFORM_BYTES,
    );
    if (!toroidalSlice) {
      let fallbackUBO: GPUBuffer | undefined;
      if (surfaceTile) {
        fallbackUBO = host._toroidalFallbackTileUBOs.get(surfaceTile);
        if (!fallbackUBO) {
          fallbackUBO = device.createBuffer({
            label: "Globe toroidal clipmap fallback tile UBO",
            size: TOROIDAL_CLIPMAP_UNIFORM_BYTES,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
          });
          host._toroidalFallbackTileUBOs.set(surfaceTile, fallbackUBO);
        }
      } else {
        if (!host._toroidalNullTileFallbackUBO) {
          host._toroidalNullTileFallbackUBO = device.createBuffer({
            label: "Globe toroidal clipmap fallback pass UBO",
            size: TOROIDAL_CLIPMAP_UNIFORM_BYTES,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
          });
        }
        fallbackUBO = host._toroidalNullTileFallbackUBO;
      }
      device.queue.writeBuffer(
        fallbackUBO,
        0,
        gpuData(host._toroidalUniformScratch),
      );
      toroidalSlice = { buffer: fallbackUBO, offset: 0 };
    }
    const toroidalBG = createToroidalGroup2BindGroup(host, toroidalSlice, {
      materialBuffer: matUBO,
      materialImageView: matImage,
      materialImageSampler: host._sampler!,
      materialHeightsView: matHeights,
      materialHeightsSampler: host._sampler!,
      cloudShadowView,
      cloudShadowSampler,
      vectorBuffer,
      clippingBuffer,
      hydroFlowBuffer,
    });
    if (toroidalBG) {
      return { kind: "toroidal", bindGroup: toroidalBG };
    }
  }

  const cache = host._bindGroupCache;
  const key =
    `2|${cache.idOf(waterMaskView)}|${cache.idOf(normalMapView)}|` +
    `${cache.idOf(matUBO)}|${cache.idOf(matImage)}|${cache.idOf(matHeights)}|` +
    `${cache.idOf(cloudShadowView)}|${cache.idOf(vectorBuffer)}|${cache.idOf(clippingBuffer)}|` +
    `${cache.idOf(hydroFlowBuffer)}`;
  return {
    kind: "standard",
    key,
    waterMaskView,
    normalMapView,
    matUBO,
    matImage,
    matHeights,
    cloudShadowView,
    cloudShadowSampler,
    vectorBuffer,
    clippingBuffer,
    hydroFlowBuffer,
  };
}

export function buildStandardGlobeGroup2LeadingEntries(
  host: GlobeWaterMaterialBindGroupHost,
  resolved: Extract<ResolvedGlobeGroup2Result, { kind: "standard" }>,
): GPUBindGroupEntry[] {
  return [
    { binding: 0, resource: resolved.waterMaskView },
    { binding: 1, resource: host._waterMaskSampler! },
    { binding: 2, resource: resolved.normalMapView },
    { binding: 3, resource: host._oceanNormalSampler! },
    { binding: 4, resource: { buffer: resolved.matUBO } },
    { binding: 5, resource: resolved.matImage },
    { binding: 6, resource: host._sampler! },
    { binding: 7, resource: resolved.matHeights },
    { binding: 8, resource: host._sampler! },
    { binding: 9, resource: resolved.cloudShadowView },
    { binding: 10, resource: resolved.cloudShadowSampler },
  ];
}

export interface GlobePassBindGroupHost extends GlobeTilePassBatcherHost {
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
  _createWaterOceanMaterialBindGroup(
    surfaceTile: CesiumGlobeSurfaceTile | null,
    tileProvider: CesiumGlobeTileProvider,
    materialEntry: MaterialPipelineCacheEntry | null,
    material: { uniforms: Record<string, unknown> } | null,
    tile?: { rectangle?: CesiumRectangle } | null,
  ): GPUBindGroup;
}

export interface PreparedGlobePassBundle {
  drawState: PackedGlobePassState;
  bindGroup0: GPUBindGroup;
  bindGroup1: GPUBindGroup;
  bindGroup3: GPUBindGroup;
  baseBindGroups: [GPUBindGroup, GPUBindGroup, GPUBindGroup, GPUBindGroup];
  bindGroup0DynamicOffsets: number[];
}

export function prepareGlobePassBindGroupBundle(
  host: GlobePassBindGroupHost,
  device: GPUDevice,
  tile: GlobeTileHandle,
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
  eclipseUB: GPUBufferSlice,
  bindGroup3: GPUBindGroup,
): PreparedGlobePassBundle {
  const drawState = packGlobeTilePassUniformsAndIndexState(
    host,
    device,
    tile,
    tileKey,
    surfaceTile,
    tileProvider,
    mesh,
    gpuResources,
    frameState,
    uniformState,
    passLayers,
    isSubsequentPass,
    debugWireframe,
    cameraUnderground,
    globeTranslucent,
  );
  const bg0 = host._getOrCreateBindGroup0(
    device,
    drawState.cameraUB,
    drawState.tileUB,
    eclipseUB,
  );
  const bindGroup0 = bg0.bindGroup;
  const bindGroup0DynamicOffsets = bg0.dynamicOffsets;
  const bindGroup1 = host._createTextureBindGroup(device, passLayers);
  const bindGroup2 = host._createWaterOceanBindGroup(
    device,
    isSubsequentPass
      ? ({
          clippingPolygonData: (
            surfaceTile as { clippingPolygonData?: unknown } | null | undefined
          )?.clippingPolygonData,
        } as unknown as CesiumGlobeSurfaceTile)
      : surfaceTile,
    tileProvider,
    tile,
  );
  return {
    drawState,
    bindGroup0,
    bindGroup1,
    bindGroup3,
    baseBindGroups: [bindGroup0, bindGroup1, bindGroup2, bindGroup3],
    bindGroup0DynamicOffsets,
  };
}

export function pushGlobeDepthOnlyPrePassCommand(
  commands: TileDrawDescriptor[],
  depthPipeline: GPURenderPipeline,
  bundle: PreparedGlobePassBundle,
  gpuResources: TileGPUResources,
  tile: GlobeTileHandle,
  surfaceTile: CesiumGlobeSurfaceTile,
): void {
  commands.push(
    buildGlobeTileDrawDescriptor(
      depthPipeline,
      undefined,
      bundle.baseBindGroups,
      bundle.bindGroup0DynamicOffsets,
      gpuResources,
      bundle.drawState,
      tile,
      surfaceTile,
      false,
    ),
  );
}

export function pushGlobeFinalPassCommand(
  host: GlobeTilePassBatcherHost,
  commands: TileDrawDescriptor[],
  pipeline: GPURenderPipeline,
  bundle: PreparedGlobePassBundle,
  bindGroup2Final: GPUBindGroup,
  gpuResources: TileGPUResources,
  tile: GlobeTileHandle,
  surfaceTile: CesiumGlobeSurfaceTile,
  isSubsequentPass: boolean,
  useClipDistances: boolean,
): void {
  appendGlobePrimaryPassCommand(
    host,
    commands,
    pipeline,
    [bundle.bindGroup0, bundle.bindGroup1, bindGroup2Final, bundle.bindGroup3],
    bundle.bindGroup0DynamicOffsets,
    gpuResources,
    bundle.drawState,
    tile,
    surfaceTile,
    isSubsequentPass,
    useClipDistances,
  );
}

export function getOrCreateGlobeBindGroup0(
  cache: WebGPUGlobeBindGroupCache,
  layout: GPUBindGroupLayout,
  device: GPUDevice,
  cameraUB: GPUBufferSlice,
  tileUB: GPUBufferSlice,
  eclipseUB: GPUBufferSlice,
): { bindGroup: GPUBindGroup; dynamicOffsets: number[] } {
  const key =
    `0|${cache.idOf(cameraUB.buffer)}|${cache.idOf(tileUB.buffer)}|` +
    `${cache.idOf(eclipseUB.buffer)}`;
  const bindGroup = cache.getOrCreate(key, () =>
    device.createBindGroup({
      layout,
      entries: [
        {
          binding: 0,
          resource: { buffer: cameraUB.buffer, offset: 0, size: cameraUB.size },
        },
        {
          binding: 1,
          resource: { buffer: tileUB.buffer, offset: 0, size: tileUB.size },
        },
        {
          binding: 2,
          resource: {
            buffer: eclipseUB.buffer,
            offset: 0,
            size: eclipseUB.size,
          },
        },
      ],
    }),
  );
  return {
    bindGroup,
    dynamicOffsets: [cameraUB.offset, tileUB.offset, eclipseUB.offset],
  };
}

export function createGlobeWaterOceanMaterialBindGroup(
  host: GlobeWaterMaterialBindGroupHost & {
    _eclipseUniforms: WebGPUGlobeEclipseUniforms;
    _diagLastLayerCountLogMs: number;
    _logDepthEnabled: boolean;
    _enhancedOceanEnabled: boolean;
    _underwaterOpticsEnabled: boolean;
    _waterProviderParityEnabled: boolean;
  },
  surfaceTile: CesiumGlobeSurfaceTile | null,
  tileProvider: CesiumGlobeTileProvider,
  materialEntry: MaterialPipelineCacheEntry | null,
  material: { uniforms: Record<string, unknown> } | null,
  tile?: { rectangle?: CesiumRectangle } | null,
): GPUBindGroup {
  const resolved = resolveGlobeGroup2Resources(
    host,
    surfaceTile,
    tileProvider,
    materialEntry,
    material,
    tile,
  );
  if (resolved.kind === "toroidal") {
    return resolved.bindGroup;
  }
  const vectorBuffer = resolved.vectorBuffer;
  const clippingBuffer = resolved.clippingBuffer;
  const hydroFlowBuffer = resolved.hydroFlowBuffer;
  return host._bindGroupCache.getOrCreate(resolved.key, () =>
    host._device!.createBindGroup({
      layout: host._bindGroupLayout2!,
      entries: [
        ...buildStandardGlobeGroup2LeadingEntries(host, resolved),
        { binding: 11, resource: { buffer: vectorBuffer } },
        { binding: 13, resource: { buffer: clippingBuffer } },
        { binding: 14, resource: { buffer: hydroFlowBuffer } },
      ],
    }),
  );
}

export function emitGlobePrimaryAndTranslucentPassCommands(
  host: GlobeWaterMaterialBindGroupHost &
    GlobePassBindGroupHost & {
      _eclipseUniforms: WebGPUGlobeEclipseUniforms;
      _diagLastLayerCountLogMs: number;
      _logDepthEnabled: boolean;
      _enhancedOceanEnabled: boolean;
      _underwaterOpticsEnabled: boolean;
      _waterProviderParityEnabled: boolean;
    },
  commands: TileDrawDescriptor[],
  pipeline: GPURenderPipeline,
  productionPipeline: GPURenderPipeline | null,
  debugPipeline: GPURenderPipeline | null,
  bundle: PreparedGlobePassBundle,
  gpuResources: TileGPUResources,
  tile: GlobeTileHandle,
  surfaceTile: CesiumGlobeSurfaceTile,
  tileProvider: CesiumGlobeTileProvider,
  frameState: CesiumFrameState,
  materialEntry: MaterialPipelineCacheEntry | null,
  tpMaterial: { uniforms: Record<string, unknown> } | undefined,
  flags: {
    debugWireframe: boolean;
    cameraUnderground: boolean;
    globeTranslucent: boolean;
    backTranslucent: boolean;
  },
  isSubsequentPass: boolean,
  useClipDistances: boolean,
): void {
  const routeTranslucent =
    flags.globeTranslucent &&
    !flags.cameraUnderground &&
    !flags.debugWireframe &&
    productionPipeline !== null;

  if (routeTranslucent && !isSubsequentPass) {
    if (flags.backTranslucent) {
      const backStart = commands.length;
      appendGlobeTranslucentBackCommand(
        host,
        commands,
        debugPipeline,
        bundle.baseBindGroups,
        bundle.bindGroup0DynamicOffsets,
        gpuResources,
        bundle.drawState,
        tile,
        surfaceTile,
        useClipDistances,
      );
      for (let i = backStart; i < commands.length; i++) {
        commands[i].globeTranslucentOrder = 0;
      }
    } else {
      const backStart = commands.length;
      appendGlobeOpaqueBackCommand(
        host,
        commands,
        debugPipeline,
        bundle.baseBindGroups,
        bundle.bindGroup0DynamicOffsets,
        gpuResources,
        bundle.drawState,
        tile,
        surfaceTile,
        useClipDistances,
      );
      for (let i = backStart; i < commands.length; i++) {
        commands[i].globeOpaqueBackFace = true;
        // The back can still draw a classic fallback after the front has
        // resolved. Its depth reaches refraction before the blended front.
        if (host._enhancedOceanEnabled) {
          noteGlobeDepthPipeline(frameState, commands[i].pipeline);
        }
      }
    }
  }

  // Pass 0 without a globe material asks for group 2 with the arguments the
  // pass bundle used, so it draws with the bundle's bind group.
  const bindGroup2Final =
    materialEntry === null && !isSubsequentPass
      ? bundle.baseBindGroups[2]
      : host._createWaterOceanMaterialBindGroup(
          surfaceTile,
          tileProvider,
          materialEntry,
          materialEntry ? tpMaterial! : null,
          tile,
        );
  const frontStart = commands.length;
  pushGlobeFinalPassCommand(
    host,
    commands,
    pipeline,
    bundle,
    bindGroup2Final,
    gpuResources,
    tile,
    surfaceTile,
    isSubsequentPass,
    useClipDistances,
  );
  if (routeTranslucent) {
    for (let i = frontStart; i < commands.length; i++) {
      commands[i].globeTranslucentOrder = 1;
    }
  }
}
