/// <reference types="@webgpu/types" />
import {
  adoptGlobePipelineWarmup,
  withExpectedSceneTarget,
  type GlobeExpectedContext,
  type GlobeExpectedSceneTarget,
  type GlobePrewarmContext,
  type GlobePipelinePrewarmOptions,
} from "./WebGPUGlobeSurfaceWarmup.js";
import {
  sceneTargetColorFormat,
  sceneTargetSampleCount,
} from "./WebGPUSceneFramebuffer.js";
import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";
import {
  initShaderCache as initShaderCacheHelper,
  getMaterialShaderModule as getMaterialShaderModuleHelper,
  resolveWaterProviderParity,
} from "./WebGPUGlobeSurfaceShaders.js";
import type { ImageryRealizationContext } from "./WebGPUGlobeSurfaceTextures.js";
import { WebGPUSharedImageryRealizations } from "./WebGPUSharedImageryRealizations.js";
import {
  buildPipelineDescriptor,
  warmDefaultPipelines as warmDefaultPipelinesHelper,
} from "./WebGPUGlobeSurfacePipelines.js";
import { ShaderDefine } from "./WebGPUShaderDefines.js";
import { isWebGPULogDepthActive } from "./WebGPULogDepth.js";
import {
  findGlobePipelineVariant,
  type GlobePipelineVariantInfo,
  type GlobePipelineVariantKind,
} from "./WebGPUGlobeSurfacePipelineKey.js";
import {
  evictStaleResources as evictStaleResourcesHelper,
  removeImageryTexture as removeImageryTextureHelper,
} from "./WebGPUGlobeSurfaceTileBuffers.js";
import {
  createGlobeTileFrameReuse,
  recordGlobeTileFastCommands,
  type GlobeTileFrameReuse,
} from "./WebGPUGlobeTileFastPath.js";
import {
  prepareGlobeTileFrame,
  resolveGlobeTileMaterial,
  tryGlobeTileFrameFastPath,
} from "./WebGPUGlobeTileFramePrep.js";
import { WebGPUGlobeEclipseUniforms } from "./WebGPUGlobeEclipseUniforms.js";
import { WebGPUGlobeBindGroupCache } from "./WebGPUGlobeBindGroupCache.js";
import type { MaterialPipelineCacheEntry } from "./WebGPUGlobeMaterial.js";
import type { FallbackLogContext } from "./WebGPUFallbackWarning.js";
import { WebGPUGlobeTileUniformSlotPool } from "./WebGPUGlobeTileUniformSlotPool.js";
import type { WebGPURenderPipelineCache } from "./WebGPURenderPipelineCache.js";
import {
  CAMERA_UNIFORM_FLOATS,
  TILE_UNIFORM_FLOATS,
  TOROIDAL_CLIPMAP_UNIFORM_FLOATS,
  MAX_IMAGERY_LAYERS,
  DebugFragmentMode,
  type GlobePipelineEntry,
  type TileGPUResources,
  type ImageryGPUTexture,
  type TileDrawDescriptor,
  type WebGPUGlobeLogicalCounters,
} from "./WebGPUGlobeSurfaceTypes.js";
import { releaseToroidalClipmapTexture } from "./WebGPUGlobeToroidalClipmap.js";
import {
  GlobeOceanTierTransition,
  GlobeUnderwaterWarmPlan,
  markGlobePipelineLidsSea,
  noteGlobeDepthPipeline,
  resolveUnderwaterTier,
  stashResolvedPipelinesAsFallback,
} from "./WebGPUGlobeSurfaceOceanTiers.js";
import {
  clearGlobeSecondaryPipelineCaches,
  destroyGlobeSurfaceResources,
  finishOceanTierTick,
  getOrCreateGlobeFrameEffectsBindGroup,
  initializeGlobeSurfaceResources,
  resolveOceanTierEyeHeight,
  syncGlobeTileUniformSlotPool,
  syncGlobeToroidalAndWeatheringState,
  type GlobeEffectsMemoContext,
} from "./WebGPUGlobeFrameEffectsBindGroups.js";
import {
  buildGlobeMaterialColorKey,
  createGlobeImageryTextureBindGroup,
  createGlobeWaterOceanMaterialBindGroup,
  emitGlobePrimaryAndTranslucentPassCommands,
  ensureGlobeMaterialCacheEntry,
  finalizeMaterialVariantPipeline,
  getOrCreateGlobeBindGroup0,
  uploadGlobeMaterialUBO,
} from "./WebGPUGlobeWaterAndMaterialBindGroups.js";
import {
  extractFirstTileCommandDescriptor,
  finalizeGlobeTileCommands,
  listAllGlobeRendererPipelineVariants,
  prepareGlobeTileMeshAndInputs,
  type GlobeTileHandle,
} from "./WebGPUGlobeTilePassBatcher.js";
import {
  getOrCreateGlobeCaptureTileCommands,
  ensureWireframeCentralCache,
  finishWireframeTileCommands,
  prepareGlobePassBundleFromInputs,
  prepareGlobePassSelection,
  prepareWireframeTilePass,
} from "./WebGPUGlobeCaptureAndWireframeCommands.js";

export type { TileDrawDescriptor } from "./WebGPUGlobeSurfaceTypes.js";
export { DebugFragmentMode } from "./WebGPUGlobeSurfaceTypes.js";
export { resolveGlobeTileMaterial } from "./WebGPUGlobeTileFramePrep.js";

/**
 * WebGPU Globe Surface Renderer
 *
 * Converts terrain tile data (from GlobeSurfaceTileProvider) into WebGPU
 * draw commands. Manages pipeline creation, vertex/index buffer upload,
 * imagery texture creation, and per-tile uniform buffer management.
 *
 * Supports:
 *   - Uncompressed terrain (TerrainQuantization.NONE)
 *   - Quantized terrain (TerrainQuantization.BITS12)
 *   - Up to 4 imagery layers per draw call (multi-pass for >4)
 *   - Water mask textures for ocean rendering
 *   - Day/night alpha blending per imagery layer
 *   - Cartographic limit rectangle clipping
 *   - Fog, atmosphere, and Lambert diffuse lighting
 *   - Multi-pass rendering for tiles with >4 imagery layers
 *   - Globe translucency blend pipeline variants
 *
 * @private
 */
export class WebGPUGlobeSurfaceRenderer {
  // Public underscore: shared with helper modules.
  public _device: GPUDevice | null = null;
  public _diagTileCount = 0;
  private _diagLastLogTime = 0;
  public _diagLastLayerCountLogMs = 0;
  public _diagLastFogLogMs = 0;
  public _diagFogMissingLogged = false;
  public _lastOverflowWarnTime = 0;

  public _diagShouldLog(): boolean {
    //>>includeStart('debug', pragmas.debug);
    if (this._diagTileCount !== 0) {
      return false;
    }
    const now = performance.now();
    if (now - this._diagLastLogTime < 3000) {
      return false;
    }
    this._diagLastLogTime = now;
    return true;
    //>>includeEnd('debug');
    return false;
  }

  public _lastProbeFlag = false;
  public _pipelineCache: Map<string, GlobePipelineEntry> = new Map();
  public _fallbackPipelineCache: Map<string, GPURenderPipeline> = new Map();
  public _oceanTier: GlobeOceanTierTransition = new GlobeOceanTierTransition();
  public _underwaterWarmPlan: GlobeUnderwaterWarmPlan =
    new GlobeUnderwaterWarmPlan();
  public _centralPipelineCache: WebGPURenderPipelineCache | null = null;
  public _shaderModuleCache: WebGPUShaderModuleCache | null = null;
  public _shaderCode: string = "";
  public _debugFragmentShaderModules = new Map<
    string,
    GPUShaderModule | null
  >();
  public _debugFragmentPipelineCache: Map<string, GlobePipelineEntry> =
    new Map();
  public _capturePipelineCache: Map<string, GlobePipelineEntry> = new Map();
  public _clipDistancesShaderModules = new Map<
    number,
    GPUShaderModule | null
  >();
  public _sampler: GPUSampler | null = null;
  public _waterMaskSampler: GPUSampler | null = null;
  public _bindGroupLayout0: GPUBindGroupLayout | null = null;
  public _bindGroupLayout1: GPUBindGroupLayout | null = null;
  public _bindGroupLayout2: GPUBindGroupLayout | null = null;
  public _toroidalBindGroupLayout2: GPUBindGroupLayout | null = null;
  public _effectsBGL: GPUBindGroupLayout | null = null;
  public _placeholderEffectsBG: GPUBindGroup | null = null;
  public _oceanNormalSampler: GPUSampler | null = null;
  public _toroidalPipelineLayout: GPUPipelineLayout | null = null;
  public _toroidalClipmapSampler: GPUSampler | null = null;
  public _toroidalClipmapEnabled: boolean = false;
  public _surfaceWeatheringEnabled: boolean = false;
  public _terrainPbrSynthesisEnabled: boolean = false;
  public _globeVectorClipEnabled: boolean = false;
  public _globeMaterialLightingEnabled: boolean = false;
  public _toroidalClipmapTexture: GPUTexture | null = null;
  public _toroidalClipmapView: GPUTextureView | null = null;
  public _toroidalClipmapRingSize: number = 0;
  public _toroidalClipmapLayerCount: number = 0;
  public _toroidalUniformScratch: Float32Array = new Float32Array(
    TOROIDAL_CLIPMAP_UNIFORM_FLOATS,
  );
  public _toroidalFallbackTileUBOs: WeakMap<object, GPUBuffer> = new WeakMap();
  public _toroidalNullTileFallbackUBO: GPUBuffer | null = null;
  public _currentFrameState: CesiumFrameState | null = null;
  public _cloudShadowView: GPUTextureView | null = null;
  public _cloudShadowSampler: GPUSampler | null = null;
  public _oceanNormalMapCache: Map<string, ImageryGPUTexture> = new Map();
  public _oceanNormalMapSource: unknown = null;
  public _oceanNormalMapView: GPUTextureView | null = null;
  public _pipelineLayout: GPUPipelineLayout | null = null;
  public _placeholderMaterialUBO: GPUBuffer | null = null;
  public _placeholderVectorBuffer: GPUBuffer | null = null;
  public _materialPipelineCache: Map<string, MaterialPipelineCacheEntry> =
    new Map();
  public _materialTextureCache: Map<
    string,
    { source: unknown; view: GPUTextureView }
  > = new Map();
  public _placeholderTexture: GPUTexture | null = null;
  public _placeholderView: GPUTextureView | null = null;
  public _noWaterMaskTexture: GPUTexture | null = null;
  public _noWaterMaskView: GPUTextureView | null = null;
  public _canvasFormat: GPUTextureFormat = "bgra8unorm";
  public _pickFormat: GPUTextureFormat = "rgba8unorm";
  public _sampleCount: number = 1;
  public _logDepthEnabled: boolean = false;
  public _pickLogDepthEnabled: boolean = false;
  public _enhancedOceanEnabled: boolean = false;
  public _allowGlobeDiscard: boolean = false;
  public _allowNonOceanGlobeDiscard: boolean = false;
  public _underwaterOpticsEnabled: boolean = false;
  public _waterProviderParityEnabled: boolean = false;
  public _scenePipelineFormatGeneration: number = -1;
  public _imagerySlotCount: number = MAX_IMAGERY_LAYERS;
  public _imageryReduced: boolean = false;
  public _wireframePipelineCache: Map<string, GlobePipelineEntry> = new Map();
  public _wireframeIndexCache: Map<
    string,
    { buffer: GPUBuffer; count: number; format: GPUIndexFormat }
  > = new Map();
  public _bindGroupCache: WebGPUGlobeBindGroupCache =
    new WebGPUGlobeBindGroupCache();
  public _eclipseUniforms = new WebGPUGlobeEclipseUniforms();
  public _tileUniformSlotPool: WebGPUGlobeTileUniformSlotPool | null = null;
  public _tileUniformSlotPoolActive: boolean = false;
  public _tileBufferCache: Map<string, TileGPUResources> = new Map();
  public _imageryTextureCache: Map<string, ImageryGPUTexture> = new Map();
  public _waterMaskTextureCache: Map<string, ImageryGPUTexture> = new Map();
  public _sharedImageryRealizations: WebGPUSharedImageryRealizations | null =
    null;
  public _webgpuContext: ImageryRealizationContext | null = null;
  public _lastRealizationSweepFrame = -1;
  public _logicalCounters: WebGPUGlobeLogicalCounters | null = null;
  public _cameraUniformData: Float32Array = new Float32Array(
    CAMERA_UNIFORM_FLOATS,
  );
  public _cameraMvpScratch: Float64Array = new Float64Array(16);
  public _tileUniformData: Float32Array = new Float32Array(TILE_UNIFORM_FLOATS);
  public _tileUniformU32View: Uint32Array;
  public _isDestroyed: boolean = false;
  public _isInitialized: boolean = false;
  public _effectsMemoContext: GlobeEffectsMemoContext | null = null;
  public _frameReuse: GlobeTileFrameReuse = createGlobeTileFrameReuse();
  public _pipelineFastVersion: number = 1;

  constructor() {
    this._tileUniformU32View = new Uint32Array(this._tileUniformData.buffer);
    this._logicalCounters =
      (
        globalThis as unknown as {
          __webgpuGlobeLogicalCounters?: WebGPUGlobeLogicalCounters;
        }
      ).__webgpuGlobeLogicalCounters ?? null;
    if (this._logicalCounters) {
      this._logicalCounters.rendererInstancesAttached =
        (this._logicalCounters.rendererInstancesAttached ?? 0) + 1;
    }
  }

  private _getOrCreateMaterialPipeline(
    material: {
      type: string;
      uniforms: Record<string, unknown>;
      wgslShaderSource: string;
    },
    isQuantized: boolean,
    hasNormals: boolean,
    hasWebMercatorT: boolean,
    isBlend: boolean,
    strideBytes: number,
    hasGeodeticSurfaceNormals: boolean,
    disableCulling: boolean,
  ): { pipeline: GPURenderPipeline; entry: MaterialPipelineCacheEntry } | null {
    if (!material.wgslShaderSource || material.wgslShaderSource.length === 0) {
      return null;
    }
    const device = this._device!;
    const entry = ensureGlobeMaterialCacheEntry(device, this, material);
    if (!entry) {
      return null;
    }

    const defines =
      (hasGeodeticSurfaceNormals ? ShaderDefine.GEODETIC_NORMAL : 0) |
      (this._logDepthEnabled ? ShaderDefine.LOG_DEPTH : 0) |
      (this._imageryReduced ? ShaderDefine.GLOBE_IMAGERY_REDUCED : 0);
    const geomKey = buildGlobeMaterialColorKey(
      this,
      isQuantized,
      hasNormals,
      hasWebMercatorT,
      isBlend,
      strideBytes,
      disableCulling,
      defines,
    );

    let pipeline = entry.pipelines.get(geomKey);
    if (!pipeline) {
      const descriptor = buildPipelineDescriptor(
        this,
        isQuantized,
        hasNormals,
        hasWebMercatorT,
        isBlend,
        strideBytes,
        DebugFragmentMode.NONE,
        false,
        hasGeodeticSurfaceNormals,
        disableCulling,
      );
      const module = getMaterialShaderModuleHelper(
        this,
        entry,
        material.type,
        (descriptor.defines ?? defines) | ShaderDefine.MATERIAL_APPLY,
      );
      pipeline = finalizeMaterialVariantPipeline(
        device,
        entry,
        geomKey,
        descriptor,
        module,
        this._toroidalClipmapEnabled,
        this._toroidalPipelineLayout,
        this._pipelineLayout!,
      );
    }
    uploadGlobeMaterialUBO(device, material, entry);
    return { pipeline, entry };
  }

  initialize(
    device: GPUDevice,
    shaderCode: string,
    canvasFormat: GPUTextureFormat,
  ): void {
    initializeGlobeSurfaceResources(
      this,
      device,
      shaderCode,
      canvasFormat,
      (code) => this._initShaderCache(code),
    );
  }

  get isInitialized(): boolean {
    return this._isInitialized;
  }

  prewarmDefaultPipelines(
    context: GlobePrewarmContext | null | undefined,
    frameState: { readonly useLogDepth?: boolean } | null | undefined,
    options?: GlobePipelinePrewarmOptions,
  ): number {
    const cache = adoptGlobePipelineWarmup(
      this,
      context,
      frameState,
      options,
      (enabled) => this._applyEnhancedOceanState(enabled),
      isWebGPULogDepthActive,
    );
    return cache ? warmDefaultPipelinesHelper(this, cache) : 0;
  }

  /**
   * Pre-cook the same variants before the scene's first frame, against the
   * target state the scene's own requests will make that frame settle on.
   *
   * A globe is attached to its scene well before the first frame is drawn,
   * and the pipelines take longer to compile than anything else the first
   * globe frame waits for, so asking for them at the attach starts that
   * compile earlier by the time the rest of the application's construction
   * takes. The colour format, the sample count and the depth encoding are
   * derived by the functions the first frame uses, so the pipelines land under
   * the key that frame asks for whenever the scene's requests have not changed
   * in between; the frame's own offer is unchanged and covers the case in
   * which they have.
   *
   * Nothing is adopted: the descriptors are built against a view of this
   * renderer ({@link withExpectedSceneTarget}), and the renderer's own target
   * state stays the one its frames settled on.
   *
   * @param context The context this globe will draw into.
   * @param expected What the scene asks its target for.
   * @returns The number of variants offered to the central cache.
   */
  prewarmExpectedPipelines(
    context: GlobeExpectedContext | null | undefined,
    expected: GlobeExpectedSceneTarget,
  ): number {
    const device = this._device;
    const cache = context?.webgpuPipelineCache ?? null;
    if (!this._isInitialized || !device || !context || !cache) {
      return 0;
    }
    return warmDefaultPipelinesHelper(
      withExpectedSceneTarget(this, {
        colorFormat: sceneTargetColorFormat(
          device,
          expected.highDynamicRange === true,
          context.presentationFormat ?? "bgra8unorm",
        ),
        sampleCount: sceneTargetSampleCount(
          expected.taaEnabled === true,
          expected.msaaSamples,
        ),
        logDepth: isWebGPULogDepthActive(context, expected),
        enhancedOcean: expected.enhancedOcean === true,
      }),
      cache,
    );
  }

  private _initShaderCache(code: string): void {
    initShaderCacheHelper(this, code);
  }

  private _applyEnhancedOceanState(enabled: boolean): void {
    if (this._enhancedOceanEnabled === enabled) {
      return;
    }
    this._enhancedOceanEnabled = enabled;
    const isScene3D = (this._currentFrameState?.mode ?? 3) >= 2.5;
    this._allowGlobeDiscard =
      this._allowNonOceanGlobeDiscard || (enabled && isScene3D);
    if (!enabled) {
      this._underwaterOpticsEnabled = false;
      this._underwaterWarmPlan.reset();
    }
    stashResolvedPipelinesAsFallback(
      this._pipelineCache,
      this._fallbackPipelineCache,
    );
    this._oceanTier.onEnhancedChanged(
      enabled,
      this._fallbackPipelineCache.size > 0,
    );
    this._pipelineCache.clear();
    clearGlobeSecondaryPipelineCaches(this);
    this._pipelineFastVersion++;
  }

  private _invalidatePipelines(stashFallback = true): void {
    if (stashFallback) {
      stashResolvedPipelinesAsFallback(
        this._pipelineCache,
        this._fallbackPipelineCache,
      );
    } else {
      this._fallbackPipelineCache.clear();
    }
    this._pipelineCache.clear();
    this._oceanTier.invalidate();
    clearGlobeSecondaryPipelineCaches(this);
    this._pipelineFastVersion++;
  }

  private _applyWaterProviderParityState(enabled: boolean): void {
    if (this._waterProviderParityEnabled === enabled) {
      return;
    }
    this._waterProviderParityEnabled = enabled;
    if (this._enhancedOceanEnabled) {
      return;
    }
    this._invalidatePipelines();
  }

  public _applyUnderwaterOpticsState(enabled: boolean): void {
    const effective = this._enhancedOceanEnabled && enabled;
    if (this._underwaterOpticsEnabled === effective) {
      return;
    }
    this._underwaterOpticsEnabled = effective;
    this._invalidatePipelines();
  }

  public _applyToroidalClipmapState(enabled: boolean): void {
    if (this._toroidalClipmapEnabled === enabled) {
      return;
    }
    this._toroidalClipmapEnabled = enabled;
    if (!enabled) {
      releaseToroidalClipmapTexture(this, false);
    }
    this._invalidatePipelines(false);
  }

  public _applySurfaceWeatheringState(enabled: boolean): void {
    if (this._surfaceWeatheringEnabled === enabled) {
      return;
    }
    this._surfaceWeatheringEnabled = enabled;
    this._invalidatePipelines();
  }

  public _applyTerrainPbrSynthesisState(enabled: boolean): void {
    if (this._terrainPbrSynthesisEnabled === enabled) {
      return;
    }
    this._terrainPbrSynthesisEnabled = enabled;
    this._invalidatePipelines();
  }

  public _tickOceanTier(
    tileProvider: CesiumGlobeTileProvider,
    frameState: CesiumFrameState | null | undefined,
    uniformState: CesiumUniformState | null | undefined,
  ): void {
    syncGlobeToroidalAndWeatheringState(this, tileProvider, frameState);
    this._applyEnhancedOceanState(tileProvider.enableEnhancedOcean ?? false);
    this._applyWaterProviderParityState(
      resolveWaterProviderParity(tileProvider),
    );
    const tier = resolveUnderwaterTier(
      this._enhancedOceanEnabled,
      (frameState as { cameraUnderground?: boolean } | null | undefined)
        ?.cameraUnderground === true,
      resolveOceanTierEyeHeight(frameState, uniformState),
      this._underwaterOpticsEnabled,
    );
    finishOceanTierTick(this, tier, tileProvider, frameState);
  }

  public _noteEnhancedOceanFallbackUsed(): void {
    this._oceanTier.noteFallbackUsed(this._enhancedOceanEnabled);
  }

  public _stampOceanPipelineEntry(entry: GlobePipelineEntry): void {
    this._oceanTier.stamp(entry, this._enhancedOceanEnabled);
  }

  public _noteEnhancedOceanPipelineResolved(entry: GlobePipelineEntry): void {
    markGlobePipelineLidsSea(entry);
    this._oceanTier.noteResolved(entry);
    this._pipelineFastVersion++;
  }

  public _noteEnhancedOceanPipelineFailed(entry: GlobePipelineEntry): void {
    this._oceanTier.noteFailed(entry);
  }

  public _getOceanTransitionDeficit(): number {
    return this._oceanTier.deficit;
  }

  public _getOrCreateFrameEffectsBindGroup(
    device: GPUDevice,
    frameState: CesiumFrameState,
    tileProvider: CesiumGlobeTileProvider,
    uniformState: CesiumUniformState,
  ): GPUBindGroup {
    return getOrCreateGlobeFrameEffectsBindGroup(
      this,
      device,
      frameState,
      tileProvider,
      uniformState,
    );
  }

  createTileCommands(
    tile: GlobeTileHandle,
    surfaceTile: CesiumGlobeSurfaceTile,
    tileProvider: CesiumGlobeTileProvider,
    frameState: CesiumFrameState,
    uniformState: CesiumUniformState,
  ): TileDrawDescriptor[] | null {
    if (!this._isInitialized || !this._device) {
      return null;
    }
    const device = this._device;
    const logicalCounters = this._logicalCounters;
    if (logicalCounters) {
      logicalCounters.tileCalls = (logicalCounters.tileCalls ?? 0) + 1;
    }

    syncGlobeTileUniformSlotPool(this, device, frameState);
    const reuse = this._tileUniformSlotPoolActive ? this._frameReuse : null;
    const frameEffectsBindGroup = prepareGlobeTileFrame.call(
      this,
      device,
      frameState,
      tileProvider,
      uniformState,
      logicalCounters,
      reuse,
    );
    const cachedCommands = tryGlobeTileFrameFastPath.call(
      this,
      reuse,
      frameEffectsBindGroup,
      device,
      tile,
      surfaceTile,
      tileProvider,
      frameState,
      uniformState,
    );
    if (cachedCommands !== null) {
      return cachedCommands;
    }

    const inputs = prepareGlobeTileMeshAndInputs(
      this,
      device,
      tile,
      surfaceTile,
      tileProvider,
      frameState,
    );
    if (!inputs) {
      return null;
    }
    const { gpuResources, passCount, flags } = inputs;
    const { debugWireframe, disableCulling } = flags;
    const commands: TileDrawDescriptor[] = [];
    let deferredPasses = 0;

    let debugViewDrawn = false;
    let usedProductionPipeline = false;
    for (let pass = 0; pass < passCount; pass++) {
      const isSubsequentPass = pass > 0;
      const { passLayers, useClipDistances, selected } =
        prepareGlobePassSelection(this, inputs, pass, frameState, tileProvider);
      let pipeline = selected.pipeline;
      const productionPipeline = selected.productionPipeline;
      const debugPipeline = selected.debugPipeline;
      if (selected.drewDebugView) {
        debugViewDrawn = true;
      }
      if (isSubsequentPass && debugViewDrawn) {
        continue;
      }
      if (!pipeline) {
        deferredPasses++;
        continue;
      }
      if (
        pass === 0 &&
        productionPipeline !== null &&
        pipeline === productionPipeline &&
        debugPipeline === null
      ) {
        usedProductionPipeline = true;
      }
      // Record every primary depth-writing pipeline so sea-lid tracking knows whether fallback/debug drew.
      if (!isSubsequentPass && this._enhancedOceanEnabled) {
        noteGlobeDepthPipeline(frameState, pipeline);
      }

      let materialEntry: MaterialPipelineCacheEntry | null = null;
      const tpMaterial = (
        tileProvider as unknown as {
          material?: {
            type: string;
            uniforms: Record<string, unknown>;
            wgslShaderSource: string;
          };
        }
      ).material;
      // A material with no WGSL source returns null from the builder, as does
      // one it cannot build; either way the globe draws without the material
      // and says so once per context and type.
      const matResult = resolveGlobeTileMaterial(
        frameState.context as unknown as FallbackLogContext,
        tpMaterial,
        !isSubsequentPass && !debugWireframe && debugPipeline === null,
        (material) =>
          this._getOrCreateMaterialPipeline(
            material,
            gpuResources.isQuantized,
            gpuResources.hasNormals,
            gpuResources.hasWebMercatorT,
            isSubsequentPass,
            gpuResources.strideBytes,
            gpuResources.hasGeodeticSurfaceNormals,
            disableCulling,
          ),
      );
      if (matResult) {
        pipeline = matResult.pipeline;
        materialEntry = matResult.entry;
      }

      const bindGroup3 =
        frameEffectsBindGroup ??
        this._getOrCreateFrameEffectsBindGroup(
          device,
          frameState,
          tileProvider,
          uniformState,
        );
      const bundle = prepareGlobePassBundleFromInputs(
        this,
        inputs,
        passLayers,
        isSubsequentPass,
        device,
        tile,
        surfaceTile,
        tileProvider,
        frameState,
        uniformState,
        bindGroup3,
      );
      emitGlobePrimaryAndTranslucentPassCommands(
        this,
        commands,
        pipeline,
        productionPipeline,
        debugPipeline,
        bundle,
        gpuResources,
        tile,
        surfaceTile,
        tileProvider,
        frameState,
        materialEntry,
        tpMaterial,
        flags,
        isSubsequentPass,
        useClipDistances,
      );
    }

    const result = finalizeGlobeTileCommands(
      commands,
      deferredPasses,
      frameState,
      logicalCounters,
    );
    if (reuse !== null && frameEffectsBindGroup !== null && result !== null) {
      recordGlobeTileFastCommands(
        reuse,
        this,
        inputs,
        surfaceTile,
        frameEffectsBindGroup,
        result,
        deferredPasses === 0 && !debugViewDrawn && usedProductionPipeline,
      );
    }
    return result;
  }

  createTileCommand(
    tile: GlobeTileHandle,
    surfaceTile: CesiumGlobeSurfaceTile,
    tileProvider: CesiumGlobeTileProvider,
    frameState: CesiumFrameState,
    uniformState: CesiumUniformState,
  ): TileDrawDescriptor | null {
    return extractFirstTileCommandDescriptor(
      this.createTileCommands(
        tile,
        surfaceTile,
        tileProvider,
        frameState,
        uniformState,
      ),
    );
  }

  public _getOrCreateBindGroup0(
    device: GPUDevice,
    cameraUB: { buffer: GPUBuffer; offset: number; size: number },
    tileUB: { buffer: GPUBuffer; offset: number; size: number },
    eclipseUB: { buffer: GPUBuffer; offset: number; size: number },
  ): { bindGroup: GPUBindGroup; dynamicOffsets: number[] } {
    return getOrCreateGlobeBindGroup0(
      this._bindGroupCache,
      this._bindGroupLayout0!,
      device,
      cameraUB,
      tileUB,
      eclipseUB,
    );
  }

  public _createTextureBindGroup(
    device: GPUDevice,
    passLayers: CesiumTileImagery[],
  ): GPUBindGroup {
    return createGlobeImageryTextureBindGroup(this, device, passLayers);
  }

  public _createWaterOceanBindGroup(
    device: GPUDevice,
    surfaceTile: CesiumGlobeSurfaceTile | null,
    tileProvider: CesiumGlobeTileProvider,
    tile?: { rectangle?: CesiumRectangle } | null,
  ): GPUBindGroup {
    void device;
    return this._createWaterOceanMaterialBindGroup(
      surfaceTile,
      tileProvider,
      null,
      null,
      tile,
    );
  }

  public _createWaterOceanMaterialBindGroup(
    surfaceTile: CesiumGlobeSurfaceTile | null,
    tileProvider: CesiumGlobeTileProvider,
    materialEntry: MaterialPipelineCacheEntry | null,
    material: { uniforms: Record<string, unknown> } | null,
    tile?: { rectangle?: CesiumRectangle } | null,
  ): GPUBindGroup {
    return createGlobeWaterOceanMaterialBindGroup(
      this,
      surfaceTile,
      tileProvider,
      materialEntry,
      material,
      tile,
    );
  }

  createWireframeTileCommands(
    tile: GlobeTileHandle,
    surfaceTile: CesiumGlobeSurfaceTile,
    tileProvider: CesiumGlobeTileProvider,
    frameState: CesiumFrameState,
    uniformState: CesiumUniformState,
  ): TileDrawDescriptor[] | null {
    if (!this._isInitialized || !this._device) {
      return null;
    }
    ensureWireframeCentralCache(this, frameState);

    // Sync ocean tier so `enableEnhancedOcean` toggles invalidate wireframe overlay pipelines.
    this._tickOceanTier(tileProvider, frameState, uniformState);

    const prepared = prepareWireframeTilePass(
      this,
      tile,
      surfaceTile,
      frameState,
    );
    if (!prepared) {
      return null;
    }
    const pipeline = prepared.pipeline;
    if (tileProvider.enableEnhancedOcean === true) {
      noteGlobeDepthPipeline(frameState, pipeline);
    }

    return finishWireframeTileCommands(
      this,
      prepared,
      tile,
      surfaceTile,
      tileProvider,
      frameState,
      uniformState,
    );
  }

  getOrCreateCaptureTileCommands(
    tile: GlobeTileHandle,
    surfaceTile: CesiumGlobeSurfaceTile,
    tileProvider: CesiumGlobeTileProvider,
    frameState: CesiumFrameState,
    uniformState: CesiumUniformState,
    faceFormat: GPUTextureFormat,
  ): TileDrawDescriptor[] | null {
    return getOrCreateGlobeCaptureTileCommands.call(
      this,
      tile,
      surfaceTile,
      tileProvider,
      frameState,
      uniformState,
      faceFormat,
    );
  }

  evictStaleResources(activeTileKeys: Set<string>): void {
    evictStaleResourcesHelper(this, activeTileKeys);
    this._tileUniformSlotPool?.evictStaleTiles(activeTileKeys);
  }

  removeImageryTexture(cacheKey: string): void {
    removeImageryTextureHelper(this, cacheKey);
  }

  listPipelineVariants(
    kind?: GlobePipelineVariantKind,
  ): GlobePipelineVariantInfo[] {
    return listAllGlobeRendererPipelineVariants(this, kind);
  }

  get pipeline(): GPURenderPipeline | null {
    return findGlobePipelineVariant(this._pipelineCache, {
      kind: "color",
      isQuantized: false,
      hasNormals: true,
      isBlend: false,
      useClipDistances: false,
      disableCulling: false,
      defines: 0,
    });
  }

  get pipelineNoNormals(): GPURenderPipeline | null {
    return findGlobePipelineVariant(this._pipelineCache, {
      kind: "color",
      isQuantized: false,
      hasNormals: false,
      isBlend: false,
      useClipDistances: false,
      disableCulling: false,
      defines: 0,
    });
  }

  get pipelineQuantized(): GPURenderPipeline | null {
    return findGlobePipelineVariant(this._pipelineCache, {
      kind: "color",
      isQuantized: true,
      hasNormals: true,
      isBlend: false,
      useClipDistances: false,
      disableCulling: false,
      defines: 0,
    });
  }

  get pipelineQuantizedNoNormals(): GPURenderPipeline | null {
    return findGlobePipelineVariant(this._pipelineCache, {
      kind: "color",
      isQuantized: true,
      hasNormals: false,
      isBlend: false,
      useClipDistances: false,
      disableCulling: false,
      defines: 0,
    });
  }

  get bindGroupLayout0(): GPUBindGroupLayout | null {
    return this._bindGroupLayout0;
  }

  get bindGroupLayout1(): GPUBindGroupLayout | null {
    return this._bindGroupLayout1;
  }

  get bindGroupLayout2(): GPUBindGroupLayout | null {
    return this._bindGroupLayout2;
  }

  get sampler(): GPUSampler | null {
    return this._sampler;
  }

  get placeholderTextureView(): GPUTextureView | null {
    return this._placeholderView;
  }

  destroy(): void {
    this._pipelineFastVersion++;
    this._frameReuse.preparedFrameNumber = -1;
    this._frameReuse.effectsBindGroup = null;
    destroyGlobeSurfaceResources(this);
  }

  isDestroyed(): boolean {
    return this._isDestroyed;
  }
}
