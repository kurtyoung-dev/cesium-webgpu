/// <reference types="@webgpu/types" />
import { Rectangle } from "@cesium/core";
import {
  resolveGlobeSurfaceWeathering,
  resolveGlobeTerrainPbrSynthesis,
} from "../../Scene/GlobeSurfaceWeathering.js";
import ShadowMode from "../../Scene/ShadowMode.js";
import { createEffectsBindGroup } from "./WebGPUEffectsBindGroup.js";
import type { WebGPUGlobeBindGroupCache } from "./WebGPUGlobeBindGroupCache.js";
import type { WebGPUGlobeEclipseUniforms } from "./WebGPUGlobeEclipseUniforms.js";
import { WebGPUGlobeTileUniformSlotPool } from "./WebGPUGlobeTileUniformSlotPool.js";
import type { MaterialPipelineCacheEntry } from "./WebGPUGlobeMaterial.js";
import type {
  GlobeOceanTierTransition,
  GlobeUnderwaterWarmPlan,
} from "./WebGPUGlobeSurfaceOceanTiers.js";
import {
  scheduleUnderwaterTier2Warm as scheduleUnderwaterTier2WarmHelper,
  selectDepthOnlyBackFacePipeline as selectDepthOnlyBackFacePipelineHelper,
  selectDepthOnlyFrontFacePipeline as selectDepthOnlyFrontFacePipelineHelper,
  type PipelineHost,
} from "./WebGPUGlobeSurfacePipelines.js";
import {
  createBindGroupLayouts as createBindGroupLayoutsHelper,
  createPipelineLayout as createPipelineLayoutHelper,
  createPlaceholderTexture as createPlaceholderTextureHelper,
  createSamplers as createSamplersHelper,
  type LayoutsHost,
} from "./WebGPUGlobeSurfaceLayouts.js";
import {
  evictStaleResources as evictStaleResourcesHelper,
  removeImageryTexture as removeImageryTextureHelper,
} from "./WebGPUGlobeSurfaceTileBuffers.js";
import type { ImageryRealizationContext } from "./WebGPUGlobeSurfaceTextures.js";
import {
  computeGlobeImagerySlotCount,
  MAX_IMAGERY_LAYERS,
  type GlobePipelineEntry,
  type ImageryGPUTexture,
  type TileGPUResources,
  type WebGPUGlobeLogicalCounters,
} from "./WebGPUGlobeSurfaceTypes.js";
import {
  releaseToroidalClipmapTexture,
  type ToroidalClipmapRendererHost,
  uploadToroidalClipmapStrips,
} from "./WebGPUGlobeToroidalClipmap.js";
import { clearWaterMaskTextureCache as clearWaterMaskTextureCacheHelper } from "./WebGPUGlobeSurfaceWaterMasks.js";
import { computeGlobeWaterEffectsDigest } from "./WebGPUSceneWaterVolume.js";
import type { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";
import type { WebGPUSharedImageryRealizations } from "./WebGPUSharedImageryRealizations.js";

// The terrain-global group-3 effects state — shadow receive, CSM, atmosphere
// LUT, clipping planes and polygons — is identical for every selected tile in a
// frame/view, so it is resolved and packed once and reused. The memo lives on
// the context rather than on the per-GPUDevice renderer instance so pooled
// devices shared across Scenes cannot alias camera bytes across scenes.
export interface GlobeEffectsHandleSnapshot {
  frameNumber: number;
  device: GPUDevice;
  bindGroup: GPUBindGroup;
  receiveShadowMap: unknown;
  csmParamsBuffer: unknown;
  csmArrayView: unknown;
  csmPcfRadius: number | undefined;
  lutTransmittance: unknown;
  lutInscatter: unknown;
  clippingPlanes: unknown;
  clippingPlanesLength: number;
  clippingPolygons: unknown;
  clippingPolygonsLength: number;
  tileProvider: unknown;
  waterEffectsDigest: number;
  cameraX: number;
  cameraY: number;
  cameraZ: number;
}

export type GlobeEffectsMemoContext = {
  _globeEffectsHandle?: GlobeEffectsHandleSnapshot | null;
};

export interface GlobeFrameEffectsAndLifecycleHost
  extends ToroidalClipmapRendererHost, LayoutsHost, PipelineHost {
  _device: GPUDevice | null;
  _canvasFormat: GPUTextureFormat;
  _imagerySlotCount: number;
  _imageryReduced: boolean;
  _toroidalClipmapSampler: GPUSampler | null;
  _underwaterWarmPlan: GlobeUnderwaterWarmPlan;
  _applyUnderwaterOpticsState(enabled: boolean): void;
  _isDestroyed: boolean;
  _isInitialized: boolean;
  _effectsMemoContext: GlobeEffectsMemoContext | null;
  _placeholderEffectsBG: GPUBindGroup | null;
  _logicalCounters: WebGPUGlobeLogicalCounters | null;
  _enhancedOceanEnabled: boolean;
  _allowGlobeDiscard: boolean;
  _allowNonOceanGlobeDiscard?: boolean;
  _toroidalClipmapEnabled: boolean;
  _surfaceWeatheringEnabled: boolean;
  _terrainPbrSynthesisEnabled: boolean;
  _globeMaterialLightingEnabled: boolean;
  _currentFrameState: CesiumFrameState | null;
  _pipelineCache: Map<string, GlobePipelineEntry>;
  _fallbackPipelineCache: Map<string, GPURenderPipeline>;
  _wireframePipelineCache: Map<string, GlobePipelineEntry>;
  _debugFragmentPipelineCache: Map<string, GlobePipelineEntry>;
  _capturePipelineCache: Map<string, GlobePipelineEntry>;
  _materialPipelineCache: Map<string, MaterialPipelineCacheEntry>;
  _tileBufferCache: Map<string, TileGPUResources>;
  _imageryTextureCache: Map<string, ImageryGPUTexture>;
  _waterMaskTextureCache: Map<string, ImageryGPUTexture>;
  _sharedImageryRealizations: WebGPUSharedImageryRealizations | null;
  _webgpuContext: ImageryRealizationContext | null;
  _toroidalNullTileFallbackUBO: GPUBuffer | null;
  _oceanNormalMapCache: Map<string, ImageryGPUTexture>;
  _oceanNormalMapSource: unknown;
  _oceanNormalMapView: GPUTextureView | null;
  _wireframeIndexCache: Map<
    string,
    { buffer: GPUBuffer; count: number; format: GPUIndexFormat }
  >;
  _placeholderTexture: GPUTexture | null;
  _noWaterMaskTexture: GPUTexture | null;
  _noWaterMaskView: GPUTextureView | null;
  _placeholderVectorBuffer: GPUBuffer | null;
  _bindGroupCache: WebGPUGlobeBindGroupCache;
  _eclipseUniforms: WebGPUGlobeEclipseUniforms;
  _tileUniformSlotPool: WebGPUGlobeTileUniformSlotPool | null;
  _shaderModuleCache: WebGPUShaderModuleCache | null;
  _debugFragmentShaderModules: Map<string, GPUShaderModule | null>;
  _clipDistancesShaderModules: Map<number, GPUShaderModule | null>;
  _sampler: GPUSampler | null;
  _waterMaskSampler: GPUSampler | null;
  _oceanNormalSampler: GPUSampler | null;
  _bindGroupLayout0: GPUBindGroupLayout | null;
  _bindGroupLayout1: GPUBindGroupLayout | null;
  _bindGroupLayout2: GPUBindGroupLayout | null;
  _toroidalBindGroupLayout2: GPUBindGroupLayout | null;
  _effectsBGL: GPUBindGroupLayout | null;
  _pipelineLayout: GPUPipelineLayout | null;
  _toroidalPipelineLayout: GPUPipelineLayout | null;
  _oceanTier: GlobeOceanTierTransition;
  _applyToroidalClipmapState(enabled: boolean): void;
  _applySurfaceWeatheringState(enabled: boolean): void;
  _applyTerrainPbrSynthesisState(enabled: boolean): void;
}

export function syncGlobeToroidalAndWeatheringState(
  host: GlobeFrameEffectsAndLifecycleHost,
  tileProvider: CesiumGlobeTileProvider,
  frameState: CesiumFrameState | null | undefined,
): void {
  host._currentFrameState = frameState ?? null;
  const clipmap = tileProvider.toroidalHydroClipmap;
  if (clipmap) {
    clipmap._gpuUploadActive = true;
  }
  const toroidalActive = Boolean(clipmap?.isActive);
  if (toroidalActive && clipmap) {
    uploadToroidalClipmapStrips(host, clipmap);
  }
  const toroidalReady = toroidalActive && Boolean(clipmap?.anyRingReady);
  // Keep `GlobeTerrain.wgsl` on its native 30 m per-tile waterMaskTexture when
  // the toroidal clipmap is ocean-only (backing `OceanSurface.wgsl` @binding(18)).
  host._applyToroidalClipmapState(toroidalReady && clipmap?.oceanOnly !== true);
  const pubCtx = (frameState?.context ?? host._webgpuContext) as
    | {
        _globeToroidalClipmapView?: GPUTextureView | null;
        _globeToroidalClipmapUniformData?: Float32Array | null;
        _globeToroidalClipmapActive?: boolean;
      }
    | null
    | undefined;
  if (pubCtx) {
    if (toroidalReady && clipmap && host._toroidalClipmapView) {
      let data = pubCtx._globeToroidalClipmapUniformData;
      if (!data || data.length < 48) {
        data = new Float32Array(48);
        pubCtx._globeToroidalClipmapUniformData = data;
      }
      clipmap.packUniformFloats(data, 0);
      data[40] = 0.0;
      data[41] = 0.0;
      data[42] = 0.0;
      data[43] = 0.0;
      data[44] = tileProvider?.showWaterEffect === true ? 1.0 : 0.5;
      pubCtx._globeToroidalClipmapView = host._toroidalClipmapView;
      pubCtx._globeToroidalClipmapActive = true;
    } else {
      pubCtx._globeToroidalClipmapView = null;
      pubCtx._globeToroidalClipmapActive = false;
    }
  }
  const weatheringState = resolveGlobeSurfaceWeathering(
    tileProvider as Parameters<typeof resolveGlobeSurfaceWeathering>[0],
    frameState as Parameters<typeof resolveGlobeSurfaceWeathering>[1],
  );
  host._applySurfaceWeatheringState(weatheringState.active);
  const terrainPbrState = resolveGlobeTerrainPbrSynthesis(
    tileProvider as Parameters<typeof resolveGlobeTerrainPbrSynthesis>[0],
    frameState as Parameters<typeof resolveGlobeTerrainPbrSynthesis>[1],
  );
  host._applyTerrainPbrSynthesisState(terrainPbrState.active);
  // `Globe#enableMaterialLighting`, handed on by `Globe.beginFrame`. The
  // material cache keeps one entry per state, so no cache is dropped here.
  host._globeMaterialLightingEnabled =
    (tileProvider as { enableMaterialLighting?: unknown })
      .enableMaterialLighting === true;
}

export function syncGlobeAllowDiscardState(
  host: GlobeFrameEffectsAndLifecycleHost,
  tileProvider: CesiumGlobeTileProvider,
  frameState: CesiumFrameState | null | undefined,
): void {
  const cpGuard = tileProvider?.clippingPlanes as
    | {
        enabled?: boolean;
        length?: number;
        unionClippingRegions?: boolean;
      }
    | null
    | undefined;
  const isScene3DGuard = (frameState?.mode ?? 3) >= 2.5;
  const hwClipActive =
    Boolean(frameState?.context?.useHardwareClipDistances) &&
    Boolean(
      cpGuard && cpGuard.enabled !== false && (cpGuard.length ?? 0) > 0,
    ) &&
    isScene3DGuard &&
    Boolean(cpGuard?.unionClippingRegions);
  const hasDiscardClippingPlanes =
    Boolean(
      cpGuard && cpGuard.enabled !== false && (cpGuard.length ?? 0) > 0,
    ) && !hwClipActive;
  const cpPolyGuard = tileProvider?.clippingPolygons as
    { enabled?: boolean; length?: number } | null | undefined;
  const hasClippingPolygons = Boolean(
    cpPolyGuard &&
    cpPolyGuard.enabled !== false &&
    (cpPolyGuard.length ?? 0) > 0,
  );
  const limitRect = (
    tileProvider as unknown as { cartographicLimitRectangle?: Rectangle }
  )?.cartographicLimitRectangle;
  const hasCartographicLimit = Boolean(
    limitRect && !Rectangle.equals(limitRect, Rectangle.MAX_VALUE),
  );
  const hasNonOceanDiscard =
    hasDiscardClippingPlanes || hasClippingPolygons || hasCartographicLimit;
  // Specialize enhanced-ocean 3D pipelines with discard enabled as soon as
  // enhanced ocean turns on rather than waiting for transient `oceanFftActive`
  // flips: `GlobeTerrain.wgsl` already gates the sea-lid discard on
  // `camera.waterCameraControl.z > 0.0`, while keeping `OVR_GLOBE_ALLOW_DISCARD`
  // stable avoids a 10+ s duplicate recompile storm when `OceanSurfacePrimitive`
  // activates or sleeps. Default non-ocean globes retain `0` (full Early-Z).
  const hasOceanSeaLidDiscard = isScene3DGuard && host._enhancedOceanEnabled;
  const nextAllowGlobeDiscard = hasNonOceanDiscard || hasOceanSeaLidDiscard;
  host._allowNonOceanGlobeDiscard = hasNonOceanDiscard;
  const vectorClipHost = host as unknown as {
    _globeVectorClipEnabled?: boolean;
  };
  let invalidate = false;
  if (host._allowGlobeDiscard !== nextAllowGlobeDiscard) {
    host._allowGlobeDiscard = nextAllowGlobeDiscard;
    invalidate = true;
  }
  if (Boolean(vectorClipHost._globeVectorClipEnabled) !== hasClippingPolygons) {
    vectorClipHost._globeVectorClipEnabled = hasClippingPolygons;
    invalidate = true;
  }
  if (invalidate) {
    host._pipelineCache.clear();
    host._fallbackPipelineCache.clear();
    host._materialPipelineCache.clear();
    host._capturePipelineCache.clear();
  }
}

const shadowModeRuntime = ShadowMode as typeof ShadowMode & {
  receiveShadows(shadowMode: unknown): boolean;
};

export function getOrCreateGlobeFrameEffectsBindGroup(
  host: GlobeFrameEffectsAndLifecycleHost,
  device: GPUDevice,
  frameState: CesiumFrameState,
  tileProvider: CesiumGlobeTileProvider,
  uniformState: CesiumUniformState,
): GPUBindGroup {
  const shadowState = frameState?.shadowState;
  const receivesShadows =
    shadowModeRuntime.receiveShadows(tileProvider.shadows) &&
    frameState.globeTranslucencyState?.translucent !== true;
  const candidateShadowMap = shadowState?.lightShadowMaps?.[0];
  const receiveShadowMap =
    receivesShadows &&
    shadowState?.lightShadowsEnabled &&
    candidateShadowMap &&
    candidateShadowMap.outOfView !== true
      ? candidateShadowMap
      : undefined;
  return buildGlobeFrameEffectsBindGroup(
    host,
    device,
    frameState,
    tileProvider,
    uniformState,
    receivesShadows,
    receiveShadowMap,
  );
}

export function buildGlobeFrameEffectsBindGroup(
  host: GlobeFrameEffectsAndLifecycleHost,
  device: GPUDevice,
  frameState: CesiumFrameState,
  tileProvider: CesiumGlobeTileProvider,
  uniformState: CesiumUniformState,
  receivesShadows: boolean,
  receiveShadowMap: CesiumShadowMap | undefined,
): GPUBindGroup {
  const perfMgr = (
    frameState as {
      context?: {
        performanceManager?: {
          ensureAtmosphereLUTResources?: (d: GPUDevice) => {
            transmittanceView?: GPUTextureView;
            inscatterView?: GPUTextureView;
          } | null;
        };
      };
    }
  ).context?.performanceManager;
  let atmosphereLutViews: {
    transmittance: GPUTextureView;
    inscatter: GPUTextureView;
  } | null = null;
  if (perfMgr?.ensureAtmosphereLUTResources) {
    const res = perfMgr.ensureAtmosphereLUTResources(device);
    if (res && res.transmittanceView && res.inscatterView) {
      atmosphereLutViews = {
        transmittance: res.transmittanceView,
        inscatter: res.inscatterView,
      };
    }
  }

  type CSMRendererView = {
    enabled?: boolean;
    cascadeParamsBuffer?: GPUBuffer | null;
    cascadeArrayView?: GPUTextureView | null;
    pcfRadius?: number;
  };
  const csmCandidate = frameState.context?.csmRenderer as
    CSMRendererView | null | undefined;
  const csmBinding =
    receivesShadows &&
    frameState.useCascadedShadowMaps === true &&
    csmCandidate &&
    csmCandidate.enabled === true &&
    csmCandidate.cascadeParamsBuffer &&
    csmCandidate.cascadeArrayView
      ? {
          enabled: true,
          paramsBuffer: csmCandidate.cascadeParamsBuffer,
          cascadeArrayView: csmCandidate.cascadeArrayView,
          pcfRadius: csmCandidate.pcfRadius,
        }
      : undefined;

  const tpClippingPolygons = tileProvider?.clippingPolygons;
  const activeClippingPolygons =
    tpClippingPolygons &&
    tpClippingPolygons.enabled &&
    tpClippingPolygons.length > 0
      ? tpClippingPolygons
      : undefined;

  const clippingPlanes = tileProvider?.clippingPlanes;
  const clippingPlanesLength = clippingPlanes?.length ?? 0;
  const clippingPolygonsLength = activeClippingPolygons?.length ?? 0;
  const waterEffectsDigest = computeGlobeWaterEffectsDigest(
    frameState,
    tileProvider,
  );
  const cameraPosition = uniformState.cameraPosition;
  const cameraX = cameraPosition?.x ?? 0;
  const cameraY = cameraPosition?.y ?? 0;
  const cameraZ = cameraPosition?.z ?? 0;

  const memoCtx = frameState.context as unknown as
    GlobeEffectsMemoContext | undefined;
  const frameNumber = frameState.frameNumber;
  const logicalCounters = host._logicalCounters;
  if (memoCtx && typeof frameNumber === "number") {
    const memo = memoCtx._globeEffectsHandle;
    if (
      memo &&
      memo.frameNumber === frameNumber &&
      memo.device === device &&
      memo.receiveShadowMap === receiveShadowMap &&
      memo.csmParamsBuffer === csmBinding?.paramsBuffer &&
      memo.csmArrayView === csmBinding?.cascadeArrayView &&
      memo.csmPcfRadius === csmBinding?.pcfRadius &&
      memo.lutTransmittance === atmosphereLutViews?.transmittance &&
      memo.lutInscatter === atmosphereLutViews?.inscatter &&
      memo.clippingPlanes === clippingPlanes &&
      memo.clippingPlanesLength === clippingPlanesLength &&
      memo.clippingPolygons === activeClippingPolygons &&
      memo.clippingPolygonsLength === clippingPolygonsLength &&
      memo.tileProvider === tileProvider &&
      memo.waterEffectsDigest === waterEffectsDigest &&
      memo.cameraX === cameraX &&
      memo.cameraY === cameraY &&
      memo.cameraZ === cameraZ
    ) {
      if (logicalCounters) {
        logicalCounters.effectsHandleReuses =
          (logicalCounters.effectsHandleReuses ?? 0) + 1;
      }
      return memo.bindGroup;
    }
  }

  let bindGroup3: GPUBindGroup;
  if (
    clippingPlanesLength > 0 ||
    activeClippingPolygons !== undefined ||
    atmosphereLutViews !== null ||
    receiveShadowMap !== undefined ||
    csmBinding !== undefined ||
    waterEffectsDigest !== 0
  ) {
    const fxRes = createEffectsBindGroup(device, frameState, {
      consumer: "globe",
      owner: frameState,
      globeTileProvider: tileProvider,
      clippingPlanes,
      clippingPolygons: activeClippingPolygons,
      shadowMap: receiveShadowMap,
      csm: csmBinding,
      cameraInPlaneSpace: cameraPosition,
      atmosphereLutTransmittanceView: atmosphereLutViews?.transmittance,
      atmosphereLutInscatterView: atmosphereLutViews?.inscatter,
      atmosphereLutPlanetRadii: {
        inner: 6378137.0,
        outer: 6378137.0 * 1.025,
      },
    });
    bindGroup3 = fxRes.bindGroup;
  } else {
    bindGroup3 = host._placeholderEffectsBG!;
  }

  if (memoCtx && typeof frameNumber === "number") {
    host._effectsMemoContext = memoCtx;
    memoCtx._globeEffectsHandle = {
      frameNumber,
      device,
      bindGroup: bindGroup3,
      receiveShadowMap,
      csmParamsBuffer: csmBinding?.paramsBuffer,
      csmArrayView: csmBinding?.cascadeArrayView,
      csmPcfRadius: csmBinding?.pcfRadius,
      lutTransmittance: atmosphereLutViews?.transmittance,
      lutInscatter: atmosphereLutViews?.inscatter,
      clippingPlanes,
      clippingPlanesLength,
      clippingPolygons: activeClippingPolygons,
      clippingPolygonsLength,
      tileProvider,
      waterEffectsDigest,
      cameraX,
      cameraY,
      cameraZ,
    };
  }
  if (logicalCounters) {
    logicalCounters.effectsHandlePrepares =
      (logicalCounters.effectsHandlePrepares ?? 0) + 1;
  }
  return bindGroup3;
}

/**
 * Publishes whether the per-tile uniform slot pool serves this frame and
 * creates the pool the first time it is needed. The pool backs globe render
 * bundles, so it serves a frame only when `frameState.useGlobeRenderBundles`
 * (the mirror of `scene.useGlobeRenderBundles`) is true; otherwise no pool is
 * created and every tile writes its camera and tile uniforms through
 * `writeUniformSlice`.
 */
export function syncGlobeTileUniformSlotPool(
  host: {
    _tileUniformSlotPool: WebGPUGlobeTileUniformSlotPool | null;
    _tileUniformSlotPoolActive: boolean;
  },
  device: GPUDevice,
  frameState: object,
): void {
  host._tileUniformSlotPoolActive =
    (frameState as { useGlobeRenderBundles?: boolean })
      .useGlobeRenderBundles === true;
  if (
    host._tileUniformSlotPoolActive &&
    !host._tileUniformSlotPool &&
    typeof device?.createBuffer === "function" &&
    typeof device?.queue?.writeBuffer === "function"
  ) {
    host._tileUniformSlotPool = new WebGPUGlobeTileUniformSlotPool(device);
  }
}

export function initializeGlobeSurfaceResources(
  host: GlobeFrameEffectsAndLifecycleHost,
  device: GPUDevice,
  shaderCode: string,
  canvasFormat: GPUTextureFormat,
  initShaderCache: (code: string) => void,
): void {
  if (host._isInitialized) {
    return;
  }
  host._device = device;
  host._canvasFormat = canvasFormat;
  host._imagerySlotCount = computeGlobeImagerySlotCount(device.limits);
  host._imageryReduced = host._imagerySlotCount < MAX_IMAGERY_LAYERS;
  if (host._imageryReduced) {
    // lint-debug-pragmas-allow: this device-layout degradation must remain visible
    console.warn(
      `[CesiumJS:WebGPU] Globe imagery layout reduced to ` +
        `${host._imagerySlotCount} slot(s)/pass: device ` +
        `maxSampledTexturesPerShaderStage=` +
        `${device.limits?.maxSampledTexturesPerShaderStage} < 28 ` +
        `(full globe layout). Multi-layer tiles will multi-pass.`,
    );
  }
  initShaderCache(shaderCode);
  host._eclipseUniforms.initialize(device);
  createBindGroupLayoutsHelper(host);
  createPipelineLayoutHelper(host);
  createSamplersHelper(host);
  createPlaceholderTextureHelper(host);
  host._isInitialized = true;
  (
    globalThis as { __webgpuGlobeBindGroupCache?: WebGPUGlobeBindGroupCache }
  ).__webgpuGlobeBindGroupCache = host._bindGroupCache;
  (
    globalThis as { __webgpuGlobeImagerySlotCount?: number }
  ).__webgpuGlobeImagerySlotCount = host._imagerySlotCount;
}

export function resolveOceanTierEyeHeight(
  frameState: CesiumFrameState | null | undefined,
  uniformState: CesiumUniformState | null | undefined,
): number | undefined {
  return (
    uniformState?.eyeHeight ??
    (
      frameState as
        | { camera?: { positionCartographic?: { height?: number } } }
        | null
        | undefined
    )?.camera?.positionCartographic?.height
  );
}

export function finishOceanTierTick(
  host: GlobeFrameEffectsAndLifecycleHost,
  tier: { warmEligible: boolean; wanted: boolean },
  tileProvider: CesiumGlobeTileProvider,
  frameState: CesiumFrameState | null | undefined,
): void {
  // Under enhanced ocean the discard state is settled before the tier work so
  // the warm plan and the tier see this frame's value; without it the sync
  // follows the tier work.
  const syncDiscardFirst = host._enhancedOceanEnabled;
  if (syncDiscardFirst) {
    syncGlobeAllowDiscardState(host, tileProvider, frameState);
  }
  if (tier.warmEligible) {
    for (const candidate of host._underwaterWarmPlan.arm()) {
      scheduleUnderwaterTier2WarmHelper(host, candidate);
    }
  }
  host._applyUnderwaterOpticsState(tier.wanted);
  host._oceanTier.beginFrame(frameState?.frameNumber);
  host._oceanTier.requestFrame(
    (frameState as { afterRender?: Array<() => boolean> } | null | undefined)
      ?.afterRender,
  );
  if (!syncDiscardFirst) {
    syncGlobeAllowDiscardState(host, tileProvider, frameState);
  }
}

export function sliceGlobePassImageryLayers(
  readyLayers: CesiumTileImagery[],
  pass: number,
  imagerySlots: number,
  totalLayers: number,
  logicalCounters: WebGPUGlobeLogicalCounters | null,
): CesiumTileImagery[] {
  const layerStart = pass * imagerySlots;
  const layerEnd = Math.min(layerStart + imagerySlots, totalLayers);
  const passLayers = readyLayers.slice(layerStart, layerEnd);
  if (logicalCounters) {
    logicalCounters.passLayerSlices =
      (logicalCounters.passLayerSlices ?? 0) + 1;
  }
  return passLayers;
}

export function extractGlobeProviderMaterial(
  tileProvider: CesiumGlobeTileProvider,
): {
  type: string;
  uniforms: Record<string, unknown>;
  wgslShaderSource: string;
} | null {
  const tpMaterial = (
    tileProvider as unknown as {
      material?: {
        type: string;
        uniforms: Record<string, unknown>;
        wgslShaderSource: string;
      };
    }
  ).material;
  return tpMaterial &&
    tpMaterial.wgslShaderSource &&
    tpMaterial.wgslShaderSource.length > 0
    ? tpMaterial
    : null;
}

export function selectTranslucentBackPrePassPipeline(
  host: PipelineHost,
  gpuResources: TileGPUResources,
  useClipDistances: boolean,
): GPURenderPipeline | null {
  return selectDepthOnlyBackFacePipelineHelper(
    host,
    gpuResources.isQuantized,
    gpuResources.hasNormals,
    gpuResources.hasWebMercatorT,
    gpuResources.strideBytes,
    useClipDistances,
    gpuResources.hasGeodeticSurfaceNormals,
  );
}

export function selectTranslucentFrontPrePassPipeline(
  host: PipelineHost,
  gpuResources: TileGPUResources,
  useClipDistances: boolean,
): GPURenderPipeline | null {
  return selectDepthOnlyFrontFacePipelineHelper(
    host,
    gpuResources.isQuantized,
    gpuResources.hasNormals,
    gpuResources.hasWebMercatorT,
    gpuResources.strideBytes,
    useClipDistances,
    gpuResources.hasGeodeticSurfaceNormals,
  );
}

export function clearGlobeSecondaryPipelineCaches(
  host: GlobeFrameEffectsAndLifecycleHost,
): void {
  host._wireframePipelineCache.clear();
  host._debugFragmentPipelineCache.clear();
  host._capturePipelineCache.clear();
  host._materialPipelineCache.clear();
  host._debugFragmentShaderModules.clear();
  host._clipDistancesShaderModules.clear();
}

export function destroyGlobeSurfaceResources(
  host: GlobeFrameEffectsAndLifecycleHost,
): void {
  if (host._isDestroyed) {
    return;
  }

  if (host._effectsMemoContext) {
    host._effectsMemoContext._globeEffectsHandle = null;
    host._effectsMemoContext = null;
  }

  evictStaleResourcesHelper(host as never, new Set());

  for (const cacheKey of [...host._imageryTextureCache.keys()]) {
    removeImageryTextureHelper(host as never, cacheKey);
  }

  if (host._sharedImageryRealizations) {
    const ctx = host._webgpuContext;
    host._sharedImageryRealizations.destroyAll((t) => {
      if (ctx) {
        ctx.scheduleTextureDestroy(t);
      } else {
        try {
          t.destroy();
        } catch {
          // Device already lost — destroy() is a safe no-op.
        }
      }
    });
    host._sharedImageryRealizations = null;
  }

  clearWaterMaskTextureCacheHelper(host as never, true);
  releaseToroidalClipmapTexture(host, true);
  if (host._toroidalNullTileFallbackUBO) {
    host._toroidalNullTileFallbackUBO.destroy();
    host._toroidalNullTileFallbackUBO = null;
  }

  for (const [, cached] of host._oceanNormalMapCache) {
    host._webgpuContext?.noteInlineTextureDestroy?.(cached.texture);
    cached.texture.destroy();
  }
  host._oceanNormalMapCache.clear();
  host._oceanNormalMapSource = null;
  host._oceanNormalMapView = null;
  if (host._webgpuContext) {
    const pubCtx = host._webgpuContext as unknown as {
      _globeToroidalClipmapView?: GPUTextureView | null;
      _globeToroidalClipmapActive?: boolean;
    };
    pubCtx._globeToroidalClipmapView = null;
    pubCtx._globeToroidalClipmapActive = false;
  }
  host._webgpuContext = null;

  for (const [, wf] of host._wireframeIndexCache) {
    wf.buffer.destroy();
  }
  host._wireframeIndexCache.clear();

  if (host._placeholderTexture) {
    host._placeholderTexture.destroy();
  }

  if (host._noWaterMaskTexture) {
    host._noWaterMaskTexture.destroy();
    host._noWaterMaskTexture = null;
    host._noWaterMaskView = null;
  }

  if (host._placeholderVectorBuffer) {
    host._placeholderVectorBuffer.destroy();
    host._placeholderVectorBuffer = null;
  }

  host._pipelineCache.clear();
  host._fallbackPipelineCache.clear();
  host._wireframePipelineCache.clear();
  host._debugFragmentPipelineCache.clear();
  host._bindGroupCache.clear();
  const g = globalThis as {
    __webgpuGlobeBindGroupCache?: WebGPUGlobeBindGroupCache;
  };
  if (g.__webgpuGlobeBindGroupCache === host._bindGroupCache) {
    g.__webgpuGlobeBindGroupCache = undefined;
  }
  host._eclipseUniforms.destroy();
  if (host._tileUniformSlotPool) {
    host._tileUniformSlotPool.destroy();
    host._tileUniformSlotPool = null;
  }
  if (host._shaderModuleCache) {
    host._shaderModuleCache.destroy();
    host._shaderModuleCache = null;
  }
  host._debugFragmentShaderModules.clear();
  host._clipDistancesShaderModules.clear();
  host._sampler = null;
  host._waterMaskSampler = null;
  host._toroidalClipmapSampler = null;
  host._oceanNormalSampler = null;
  host._bindGroupLayout0 = null;
  host._bindGroupLayout1 = null;
  host._bindGroupLayout2 = null;
  host._toroidalBindGroupLayout2 = null;
  host._effectsBGL = null;
  host._placeholderEffectsBG = null;
  host._pipelineLayout = null;
  host._toroidalPipelineLayout = null;
  host._toroidalClipmapEnabled = false;
  host._surfaceWeatheringEnabled = false;
  host._terrainPbrSynthesisEnabled = false;
  host._currentFrameState = null;
  host._device = null;
  host._isInitialized = false;
  host._isDestroyed = true;
}
