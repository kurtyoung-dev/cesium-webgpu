/// <reference types="@webgpu/types" />
/**
 * WebGPU Scene Renderer — Multi-frustum command execution orchestrator.
 *
 * @private
 */

import { applySceneAtmosphereDerivedLighting } from "../../Scene/AtmosphereDerivedLighting.js";
import type { WebGPUContext } from "./WebGPUContext.js";
import {
  WebGPUSceneFramebuffer,
  sceneTargetSampleCount,
} from "./WebGPUSceneFramebuffer.js";
import { WebGPUEdgeFramebuffer } from "./WebGPUEdgeFramebuffer.js";
import { WebGPUTranslucentTileClassification } from "./WebGPUTranslucentTileClassification.js";
import { WebGPUOIT } from "./WebGPUOIT.js";
import { WebGPUClusteredLightingDispatcher } from "./WebGPUClusteredLightingDispatcher.js";
import { WebGPUGlobeDepth } from "./WebGPUGlobeDepth.js";
import {
  WebGPUDepthPlane,
  type WebGPUDepthPlanePassKind,
} from "./WebGPUDepthPlane.js";
import { WebGPUPostProcessPipeline } from "./WebGPUPostProcessPipeline.js";
import { WebGPUDebugDepthOverlay } from "./WebGPUDebugDepthOverlay.js";
import { WebGPUDebugGBufferOverlay } from "./WebGPUDebugGBufferOverlay.js";
import { WebGPUDebugFrustumOverlay } from "./WebGPUDebugFrustumOverlay.js";
import { WebGPUBoundingVolumeDebugPass } from "./WebGPUBoundingVolumeDebugPass.js";
import { executePickPass } from "./WebGPUSceneRendererPickPass.js";
import type { EnvironmentalCloudFrameOutcome } from "./WebGPUSceneRendererEnvironmentalEffects.js";
import type { ClusteredLightingBuffers } from "./WebGPUSceneRendererClusteredLighting.js";
import type { TileIndirectStatus } from "./WebGPUSceneRenderer3DTilePasses.js";
import { isDeviceLost } from "./WebGPUDeviceInvalidationBus.js";
import { executeSceneCommands } from "./WebGPUSceneRendererExecuteCommands.js";
import {
  ensureDepthPlane,
  ensureResources,
  syncSceneAttachmentDemandForFrame,
} from "./WebGPUSceneRendererEnsureResources.js";
import {
  WebGPUCpuPassProfiler,
  type CpuPassProfile,
  type CpuScenePhaseName,
} from "./WebGPUCpuPassProfiler.js";
import {
  executeBatch,
  executeBatchDepthOnly,
  executeBatchIndirect,
  executeBatchTranslucent,
  executeWebGPUCommand,
  selectCommandVariant,
  sortCommandsBackToFront,
  sortCommandsFrontToBack,
  sortGaussianSplatsBackToFront,
  type GpuSortDebugCapture,
  type WebGPURenderFrameConfig,
} from "./WebGPUSceneRendererCommandBatch.js";
import {
  beginSceneDepthPlanePass,
  clearSceneDepthStencil,
  ensureSceneRendererColorResolved,
  executeScene3DTilePasses,
  executeSceneEnvironmentalEffects,
  executeSceneGlobePass,
  executeSceneOpaquePass,
  executeSceneOverlayPass,
  executeSceneTranslucentPass,
  renderSceneDepthPlane,
  resumeSceneRendererPass,
  updateSceneFrustumUniforms,
} from "./WebGPUSceneRendererFrustumAndOpaquePasses.js";
import {
  captureSceneRefraction,
  dispatchSceneClusteredLighting,
  executeSceneGBufferProducer,
  getSceneClusteredLightingBuffers,
  runSceneInvertClassificationComposite,
  runSceneVelocityPass,
} from "./WebGPUSceneRendererGBufferAndVelocity.js";
import {
  executeSceneBoundingVolumeDebugPass,
  executeSceneDebugDepthOverlay,
  executeSceneDebugFrustumOverlay,
  executeSceneDebugGBufferOverlay,
  executeScenePassCommands,
  runScenePostProcessing,
} from "./WebGPUSceneRendererPostAndDebugPasses.js";
import {
  applySceneSortedOrder,
  clearActiveGpuFilteredIndirectBuffer,
  destroySceneRendererResources,
  encodeSinglePhaseSceneGpuGate,
  encodeTwoPhaseSceneOcclusion,
  filterSceneByHiZVisibility,
  getSceneGpuSortConsumeSnapshot,
  getSceneTwoPhaseOcclusionStatistics,
  gpuCullSceneCommands,
  gpuCullSceneCommandsForTranslucent,
} from "./WebGPUSceneRendererGpuCulling.js";
import type {
  TwoPhaseCompactionOutput,
  TwoPhaseOcclusionStats,
  WebGPUTwoPhaseOcclusionDispatcher,
} from "./WebGPUTwoPhaseOcclusionDispatcher.js";
import {
  dispatchSceneGPUSortKeys,
  dispatchSceneHiZForNextFrame,
} from "./WebGPUSceneRendererHiZAndGpuSort.js";
import {
  buildSceneShadowCascadeCullStats,
  getSceneContainmentStats,
  getSceneHighDensityCullStats,
} from "./WebGPUSceneRendererDiagnostics.js";

export {
  selectCommandVariant,
  sortCommandsBackToFront,
  sortCommandsFrontToBack,
  sortGaussianSplatsBackToFront,
  executeBatch,
  executeBatchIndirect,
  executeBatchDepthOnly,
  executeBatchTranslucent,
  executeWebGPUCommand,
  encodeTwoPhaseSceneOcclusion,
  encodeSinglePhaseSceneGpuGate,
};
export type { WebGPURenderFrameConfig };

const GLOBE_PIPELINE_WARM_MAX_ATTEMPTS = 8;

export class WebGPUSceneRenderer {
  _isDestroyed: boolean = false;
  _frustumScratch: object | null = null;
  _projectionJitterRestore: Float64Array | null = null;
  _infiniteProjectionJitterRestore: Float64Array | null = null;
  _lastContext: WebGPUContext | null = null;
  public _scene: unknown = null;
  public _sceneFramebuffer: WebGPUSceneFramebuffer | null = null;
  public _edgeFramebuffer: WebGPUEdgeFramebuffer | null = null;
  public _translucentTileClassification: WebGPUTranslucentTileClassification | null =
    null;
  public _oit: WebGPUOIT | null = null;
  public _webgpuOITEnabled: boolean = true;
  public _lastOITRequested: boolean = false;
  public _webgpuOITActiveThisFrame: boolean = false;
  public _globeDepth: WebGPUGlobeDepth | null = null;
  public _depthPlane: WebGPUDepthPlane | null = null;
  public _postProcess: WebGPUPostProcessPipeline | null = null;
  public _debugDepthOverlay: WebGPUDebugDepthOverlay | null = null;
  _depthOverlayWarningLogged: boolean = false;
  public _debugGBufferOverlay: WebGPUDebugGBufferOverlay | null = null;
  _gbufferProducerWarnedNoDepth: boolean = false;
  public _debugFrustumOverlay: WebGPUDebugFrustumOverlay | null = null;
  public _boundingVolumeDebugPass: WebGPUBoundingVolumeDebugPass | null = null;
  public _capturedFrustumRanges: { near: number; far: number }[] = [];
  public _invertClassStencilReady: boolean = false;
  public _edgeTexturesPopulated: boolean = false;
  public _initialized: boolean = false;
  public _width: number = 0;
  public _height: number = 0;
  public _tileIndirectStatus: TileIndirectStatus = {
    requestedMode: "never",
    requested: false,
    capable: false,
    active: false,
    fallbackReason: "not-requested",
  };
  public _tileIndirectStatusFrame: number = -1;
  public _viewportX: number = 0;
  public _viewportY: number = 0;
  public _viewportWidth: number = 0;
  public _viewportHeight: number = 0;
  public _lastHDR: boolean | null = null;
  public _clusteredLightingDispatcher: WebGPUClusteredLightingDispatcher | null =
    null;
  public _lastMsaaSamples: number = 1;
  _globePipelineWarmAttempts: number = 0;
  _depthPlaneWarned: boolean = false;
  _execDebugLogged: boolean = false;
  _debugLogged: boolean = false;
  _postInitDebugLogged: boolean = false;
  public _renderPassRedirectLogged: boolean = false;
  public _ppDebugLogged: boolean = false;
  _globeValidationDone: boolean = false;
  _globePassRPLogged: boolean = false;
  _globeCountLogged: boolean = false;
  _globeCountLogFrame: number = -1;
  _globePassLastLog: number = 0;
  public _currentFrustumIndex: number = 0;
  public _deferredOITSplats: {
    commands: CesiumAnyDrawCommand[];
    count: number;
  } | null = null;
  public _splatOITDeferral: boolean = false;
  _lastCullResultsByFrustum: Map<number, GPUCullResults> = new Map();
  _gpuCullReadbackInFlight: Set<number> = new Set();
  _lastCullResultsTranslucent: GPUCullResults | null = null;
  _gpuCullFilterPoolTranslucent: CesiumAnyDrawCommand[] = [];
  _gpuCullFilterPool: CesiumAnyDrawCommand[] = [];
  _gpuCullingRequestedMode: "auto" | "always" | "never" = "never";

  public static readonly HI_Z_THRESHOLD = 2000;
  public static readonly HI_Z_THRESHOLD_HI = 2400;
  public static readonly HI_Z_THRESHOLD_LO = 1600;
  _hiZConsumeEnabled: boolean = false;

  /**
   * Enable or disable consumer-side application of Hi-Z occlusion visibility.
   * It remains disabled until result identity is tied to the producing frame,
   * frustum, and command list.
   * The build/dispatch/readback can still run in an explicitly requested
   * producer mode; this toggle only controls result consumption.
   */
  setHiZConsumeEnabled(value: boolean): void {
    this._hiZConsumeEnabled = value === true;
  }

  /** Whether occluded commands are actually dropped. */
  get hiZConsumeEnabled(): boolean {
    return this._hiZConsumeEnabled;
  }

  /**
   * Set the consumer-side activation mode for the GPU-produced front-to-back
   * sort order. `"never"` is the contained default. `"auto"` applies whenever
   * the opaque-command-count
   * gate is active and `"always"` force-applies; `"never"` is the off-gate (the
   * key generation, bitonic sort, readback, and permutation consumer are all
   * disabled, so the ordinary CPU ordering path remains unchanged).
   * Reordering opaque commands is output-invariant, so every mode is
   * byte-neutral for the final image; the mode only trades early-Z cost.
   */
  setGpuSortConsumeMode(mode: "auto" | "always" | "never"): void {
    if (mode === "auto" || mode === "always" || mode === "never") {
      this._gpuSortConsumeMode = mode;
    }
  }

  /** Current GPU-sort consumer activation mode. */
  get gpuSortConsumeMode(): "auto" | "always" | "never" {
    return this._gpuSortConsumeMode;
  }

  /**
   * Compatibility boolean for the GPU-sort consumer. `true` maps to the
   * `"always"` mode (force-apply); `false` maps to `"never"` (the
   * off-gate). Callers that need the production `"auto"` heuristic use
   * `setGpuSortConsumeMode`; a boolean cannot express it. Used by
   * `CesiumDebug.gpuSortConsume` for comparison probes.
   */
  setGpuSortConsumeEnabled(value: boolean): void {
    this._gpuSortConsumeMode = value === true ? "always" : "never";
  }

  /**
   * Whether the GPU sort order is applied while the density gate is active,
   * meaning the mode is not `"never"`. In `"auto"` or `"always"`
   * the consumer applies; in `"never"` it does not.
   */
  get gpuSortConsumeEnabled(): boolean {
    return this._gpuSortConsumeMode !== "never";
  }

  /** Internal comparison gate for the contained WebGPU OIT path. */
  setWebGPUOITEnabled(value: boolean): void {
    this._webgpuOITEnabled = value === true;
  }

  /** Whether the unsafe WebGPU OIT implementation was explicitly forced. */
  get webgpuOITEnabled(): boolean {
    return this._webgpuOITEnabled;
  }
  _hiZActiveByFrustum: Map<number, boolean> = new Map();
  _hiZDispatchCount: number = 0;
  _hiZLastInput: number = 0;
  _hiZLastFiltered: number = 0;
  public _hiZAllocated: boolean = false;
  public _hiZAllocatedFor = { width: 0, height: 0, capacity: 0 };
  _hiZSphereSoA: {
    centerX: Float32Array;
    centerY: Float32Array;
    centerZ: Float32Array;
    radius: Float32Array;
    capacity: number;
  } | null = null;
  _lastHiZVisibility: { flags: Uint32Array; count: number } | null = null;
  _hiZReadbackInFlight: boolean = false;
  _hiZConsumedThisFrame: boolean = false;
  _hiZFilterPool: CesiumAnyDrawCommand[] = [];
  public _twoPhaseOcclusionEnabled: boolean = false;
  public _twoPhaseOcclusionDispatcher: WebGPUTwoPhaseOcclusionDispatcher | null =
    null;
  public _twoPhaseOcclusionInitPending: boolean = false;
  public _twoPhaseFallbackIndirectBuffer: GPUBuffer | null = null;
  public _twoPhaseLastPhase1: TwoPhaseCompactionOutput | null = null;
  public _twoPhaseLastPhase2: TwoPhaseCompactionOutput | null = null;

  setTwoPhaseOcclusionEnabled(value: boolean): void {
    this._twoPhaseOcclusionEnabled = value === true;
    this._twoPhaseOcclusionDispatcher?.invalidateHistory();
    if (!this._twoPhaseOcclusionEnabled) {
      clearActiveGpuFilteredIndirectBuffer(this._lastContext);
    }
  }

  get twoPhaseOcclusionEnabled(): boolean {
    return this._twoPhaseOcclusionEnabled;
  }

  invalidateTwoPhaseOcclusionHistory(): void {
    this._twoPhaseOcclusionDispatcher?.invalidateHistory();
  }

  getTwoPhaseOcclusionStatistics(): TwoPhaseOcclusionStats | null {
    return getSceneTwoPhaseOcclusionStatistics(this);
  }

  public static readonly GPU_SORT_KEYS_THRESHOLD = 5000;
  public static readonly GPU_SORT_KEYS_THRESHOLD_HI = 6000;
  public static readonly GPU_SORT_KEYS_THRESHOLD_LO = 4000;
  _gpuSortActiveByFrustum: Map<number, boolean> = new Map();
  public _sortKeysAllocatedFor: number = 0;
  _sortKeysSoA: {
    distanceSquared: Float32Array;
    renderLayers: Uint32Array;
    sortPriorities: Uint32Array;
    materialSortIds: Uint32Array;
    capacity: number;
  } | null = null;
  _sortKeysDispatches: number = 0;
  _lastSortedIndices: {
    indices: Uint32Array;
    count: number;
    originalCount: number;
    compactedToOriginal: Uint32Array;
    skipped: number[];
  } | null = null;
  _sortOrderPool: CesiumAnyDrawCommand[] = [];
  _sortCompactionScratch: {
    compactedToOriginal: Uint32Array;
    skipped: number[];
  } | null = null;
  _gpuSortConsumeMode: "auto" | "always" | "never" = "never";
  _sortConsumeApplied: number = 0;
  _sortConsumeSkipped: number = 0;
  _sortConsumeAppliedThisFrame: boolean = false;
  _gpuSortDebugCapture: GpuSortDebugCapture | null = null;

  public _deviceInvalidationUnsub: (() => void) | null = null;

  public _cpuPassProfiler: WebGPUCpuPassProfiler = new WebGPUCpuPassProfiler(
    false,
  );

  /**
   * Early-frame hook that recreates the scene framebuffer and bumps the
   * scene-pipeline-format generation before primitives'
   * update methods run. Called from `Scene.render()` between
   * `context.beginFrame()` and `scene.updateEnvironment()`.
   *
   * Without this hook, the framebuffer recreation lives inside
   * `_ensureResources` which runs from `executeCommands` after
   * primitives have already populated the command list. On the
   * runtime HDR toggle frame, primitives like SkyAtmosphere would
   * emit commands referencing the old-format pipeline because the
   * generation hadn't bumped yet), then `_ensureResources` would
   * bump the generation too late, producing one transient
   * pipeline-vs-attachment validation warning per toggle direction.
   *
   * The function is idempotent — calling `_ensureResources` later
   * in the same frame is a no-op for the scene-framebuffer block
   * because `needsRecreate` is now false (HDR is the same as
   * `_lastHDR` after this method ran).
   *
   * @param config Subset of WebGPURenderFrameConfig with the fields
   *   we need (scene + context + useHDR). Full config isn't built
   *   yet at this point in the frame.
   */
  /**
   * Derive this frame's sun light and sky-irradiance ambient from the
   * atmosphere, in place of the scene's plain sun light.
   *
   * The scene publishes its own light and then offers the frame state here.
   * Owning the decision in the renderer is what keeps the shared scene code
   * free of a backend test: a backend that registers no scene renderer never
   * reaches this, and its frame state keeps the light the scene published.
   *
   * @param scene The scene whose frame state is being prepared.
   * @param frameState The frame state to publish onto.
   */
  updateDerivedLighting(
    scene: CesiumScene,
    frameState: CesiumFrameState,
  ): void {
    applySceneAtmosphereDerivedLighting(scene, frameState);
  }

  /** Minimum command count before GPU culling is worth the overhead */
  public static readonly GPU_CULL_THRESHOLD = 256;
  public static readonly GPU_CULL_THRESHOLD_HI = 384;
  public static readonly GPU_CULL_THRESHOLD_LO = 192;
  _gpuCullActiveByFrustum: Map<number, boolean> = new Map();
  _gpuCullTranslucentActiveByFrustum: Map<number, boolean> = new Map();
  _gpuCullDispatchCount: number = 0;
  _gpuCullTranslucentDispatchCount: number = 0;
  _gpuCullLastInput: number = 0;
  _gpuCullLastFiltered: number = 0;
  _gpuCullLastTranslucentInput: number = 0;
  _gpuCullLastTranslucentFiltered: number = 0;
  _statsLastFrameId: number = -1;

  prepareFrame(config: {
    scene: CesiumScene;
    context: WebGPUContext;
    useHDR: boolean;
  }): void {
    const { context } = config;
    const device: GPUDevice | undefined = context._device;
    // A device whose loss has been published backs nothing: every texture this
    // hook would allocate is invalid on arrival, and recovery replaces the
    // handle within seconds. Declining is the same answer as having no device
    // at all, and it keeps the rest of the frame off the dead one.
    if (!device || isDeviceLost(device)) {
      return;
    }

    // The MSAA bridge is enabled because every downstream scene-framebuffer
    // pipeline is sample-count-aware (SkyAtmosphere, Sun, Moon, CubeMapPanorama,
    // DepthPlane, Globe terrain, Model PBR + velocity + classification,
    // OIT composite, InvertClassification, TranslucentTileClassification,
    // GlobeDepth — every path that targets the scene FB now reads
    // `context._msaaSamples` and bakes the matching `multisample.count`
    // into its pipeline).
    //
    // `scene.msaaSamples` (default 4) is mapped to 1 or 4, the counts
    // WebGPU accepts (`webgpuSampleCount`), and propagated into
    // `context._msaaSamples`, the one value every scene-pass pipeline and
    // target reads. Triggers
    // - Scene framebuffer recreation at the new sample count through
    //   `_lastMsaaSamples` drift detection
    // - Render bundle cache invalidation through the `msaaChanged` branch
    // - `_scenePipelineFormatGeneration` bump → every generation-keyed
    //   pipeline cache (Globe, Model, OIT, InvertClassification, etc.)
    //   refreshes on the next frame
    //
    // Setting `scene.msaaSamples = 1` selects the non-multisampled path.
    //
    // TAA forces the effective sample count to 1, implementing the contract documented
    // on `Scene.taaEnabled` ("Disables MSAA when active — the two are
    // incompatible"). The velocity pass pairs the
    // single-sample rg16float velocity texture with the scene depth
    // attachment, and a 4x multisampled depth in that pass descriptor is
    // a validation error that kills the whole pass. `scene.msaaSamples`
    // itself is left untouched — toggling TAA off restores the user's
    // MSAA setting via the existing sample-count drift detection below.
    const scene = config.scene;
    const taaActive = scene.taaEnabled === true;
    const requestedSamples = sceneTargetSampleCount(
      taaActive,
      (scene as unknown as { msaaSamples?: number }).msaaSamples,
    );
    if (context._msaaSamples !== requestedSamples) {
      context._msaaSamples = requestedSamples;
    }

    const canvas: HTMLCanvasElement | OffscreenCanvas | undefined =
      context._canvas;
    const width = canvas?.width ?? 1;
    const height = canvas?.height ?? 1;
    const needsResize = width !== this._width || height !== this._height;
    const hdr = config.useHDR ?? false;
    const hdrChanged = this._lastHDR !== null && this._lastHDR !== hdr;
    // Detect MSAA sample-count drift. When the
    // bridge above writes `context._msaaSamples` from
    // `scene.msaaSamples`, the framebuffer needs recreation at the
    // new sample count and the render bundle cache must be invalidated
    // (bundles bake their pipeline's sample count at record time).
    const msaaChanged = this._lastMsaaSamples !== requestedSamples;
    const needsRecreate =
      !this._initialized || needsResize || hdrChanged || msaaChanged;
    this._lastHDR = hdr;
    this._lastMsaaSamples = requestedSamples;

    if (!this._sceneFramebuffer) {
      this._sceneFramebuffer = new WebGPUSceneFramebuffer();
    }
    if (needsRecreate) {
      const numSamples: number = requestedSamples;
      const canvasFormat: GPUTextureFormat =
        context.presentationFormat ?? "bgra8unorm";
      this._sceneFramebuffer.update(
        device,
        width,
        height,
        hdr,
        numSamples,
        canvasFormat,
      );
      context._refractionSceneView = null;
      // Resize, HDR, or MSAA changes recreate the resolve
      // texture; force the next consumer to resolve into the fresh target so
      // post-process can never sample an uninitialized resolve (Trap 6).
      context._sceneColorResolvePending = true;
    }

    const previousSceneColorFormat = context._sceneColorFormat;
    context._sceneColorFormat =
      this._sceneFramebuffer.colorFormat ?? context._sceneColorFormat;
    const colorFormatChanged =
      context._sceneColorFormat !== undefined &&
      context._sceneColorFormat !== previousSceneColorFormat;
    const mrtChanged = syncSceneAttachmentDemandForFrame(scene, context);
    if (colorFormatChanged || msaaChanged || mrtChanged) {
      context._scenePipelineFormatGeneration += 1;
      // Every cached `GPURenderBundle` bakes its pipeline's color attachment
      // formats and sample count. When
      // either the scene color format flips (HDR toggle) or the MSAA
      // sample count changes, bundles that
      // reference the old pipeline are stale and produce validation
      // errors when replayed against the new pass encoder. Wipe the
      // bundle cache here. The shared
      // `_scenePipelineFormatGeneration` counter is also bumped so
      // generation-keyed pipeline caches (model PBR, billboards,
      // polylines, etc.) refresh on the next frame.
      context.renderBundleManager?.invalidateAll?.();
    }

    // Everything a globe pipeline bakes is settled by this point: the sample
    // count was written above, and the scene framebuffer has published the
    // colour format the globe will target. Offer the variants a globe draws
    // first to the shared cache. The offer goes through a dynamic import, so
    // the work starts once this frame's synchronous half has unwound - it is
    // ahead of the first tile that asks for a pipeline because a cold globe
    // publishes no tile commands for many frames, not because it runs earlier
    // inside this one. A globe asked for the same variants when it was
    // attached to the scene, from what the scene requested then; this offer is
    // made from the state the frame settled on and adds only what that one did
    // not already ask for.
    this._warmGlobePipelines(scene, context);
  }

  /**
   * Offer the globe's first-frame pipeline variants to the shared cache, once.
   *
   * Reached through a dynamic import for the same reason the context's
   * init-time renderer warm is: a static edge from this directory into
   * `Scene/` would make the renderer eagerly depend on the scene module graph.
   * The import resolves in a microtask on a module the globe has already
   * loaded, and the work it starts is background priority, so no part of this
   * is on the path to the first drawn frame.
   *
   * Retried for a bounded number of frames rather than latched on the first
   * call: the context's init-time warm creates the device-keyed renderer
   * through a dynamic import of its own, and a frame that arrives before that
   * promise settles finds nothing to warm. A scene with no globe never
   * succeeds and stops after the cap.
   *
   * @param scene The scene whose frame is being prepared.
   * @param context The context being rendered into.
   */
  private _warmGlobePipelines(
    scene: CesiumScene,
    context: WebGPUContext,
  ): void {
    if (this._globePipelineWarmAttempts >= GLOBE_PIPELINE_WARM_MAX_ATTEMPTS) {
      return;
    }
    this._globePipelineWarmAttempts++;
    void import("../../Scene/GlobeSurfaceTileProviderRendering.js")
      .then((module) => {
        const warmed = module.warmUpGlobePipelines(context, scene);
        if (warmed > 0) {
          this._globePipelineWarmAttempts = GLOBE_PIPELINE_WARM_MAX_ATTEMPTS;
        }
      })
      .catch(() => {
        // Speculative: the render path builds every variant it needs anyway.
      });
  }

  /**
   * Ensure scene-level resources are created and sized.
   * Called once per frame before the frustum loop.
   */
  _ensureResources(config: WebGPURenderFrameConfig): void {
    // Keep this wrapper because `executeCommands` calls the resource-ensure
    // helper through `this._ensureResources(config)`.
    ensureResources(this, config);
  }
  executeCommands(config: WebGPURenderFrameConfig): void {
    if (isDeviceLost(config.context._device)) {
      return;
    }
    this._lastContext = config.context;
    clearActiveGpuFilteredIndirectBuffer(config.context);
    executeSceneCommands(this, config);
  }
  _executePickPass(config: WebGPURenderFrameConfig): void {
    // Keep this wrapper because `executeCommands` calls the pick-pass helper as
    // `this._executePickPass(config)`.
    // A pick can be the first work after recovery. Rebuild only this resource
    // family here; do not allocate the full scene/postprocess graph on a pick
    // hot path. Device identity is part of the helper's exact reuse contract.
    ensureDepthPlane(this, config);
    const maximumDraws = config.scene._view.frustumCommandsList.length;
    this._beginDepthPlanePass(config, maximumDraws);
    executePickPass(this, config);
  }

  public _updateFrustumUniforms(
    uniformState: CesiumUniformState,
    near: number,
    far: number,
    scene: CesiumScene,
  ): void {
    updateSceneFrustumUniforms(this, uniformState, near, far, scene);
  }

  public _resumeScenePass(context: WebGPUContext): void {
    resumeSceneRendererPass(this, context);
  }

  public _ensureSceneColorResolved(context: WebGPUContext): void {
    ensureSceneRendererColorResolved(this, context);
  }

  public _clearDepthStencil(context: WebGPUContext): void {
    clearSceneDepthStencil(this, context);
  }

  public _executeGlobePass(
    frustumCommands: CesiumFrustumCommands,
    config: WebGPURenderFrameConfig,
  ): void {
    executeSceneGlobePass(this, frustumCommands, config);
  }

  public _execute3DTilePasses(
    frustumCommands: CesiumFrustumCommands,
    config: WebGPURenderFrameConfig,
    onAfterTileMainPass?: () => void,
  ): void {
    executeScene3DTilePasses(
      this,
      frustumCommands,
      config,
      onAfterTileMainPass,
    );
  }

  public _executeOpaquePass(
    frustumCommands: CesiumFrustumCommands,
    config: WebGPURenderFrameConfig,
  ): void {
    executeSceneOpaquePass(this, frustumCommands, config);
  }

  public _executeTranslucentPass(
    frustumCommands: CesiumFrustumCommands,
    config: WebGPURenderFrameConfig,
  ): void {
    executeSceneTranslucentPass(this, frustumCommands, config);
  }

  public _executeOverlayPass(
    frustumCommandsList: CesiumFrustumCommands[],
    config: WebGPURenderFrameConfig,
  ): void {
    executeSceneOverlayPass(this, frustumCommandsList, config);
  }

  _beginDepthPlanePass(
    config: WebGPURenderFrameConfig,
    maximumDraws: number,
  ): void {
    beginSceneDepthPlanePass(this, config, maximumDraws);
  }

  public _renderDepthPlane(
    config: WebGPURenderFrameConfig,
    passKind: WebGPUDepthPlanePassKind,
  ): void {
    renderSceneDepthPlane(this, config, passKind);
  }

  public _executeEnvironmentalEffects(
    config: WebGPURenderFrameConfig,
    cloudFrame: EnvironmentalCloudFrameOutcome,
  ): void {
    executeSceneEnvironmentalEffects(this, config, cloudFrame);
  }

  public _executeGBufferProducer(config: WebGPURenderFrameConfig): void {
    executeSceneGBufferProducer(this, config);
  }

  public _runInvertClassificationComposite(
    config: WebGPURenderFrameConfig,
  ): void {
    runSceneInvertClassificationComposite(this, config);
  }

  public _captureRefractionScene(config: WebGPURenderFrameConfig): void {
    captureSceneRefraction(this, config);
  }

  _dispatchClusteredLighting(config: WebGPURenderFrameConfig): void {
    dispatchSceneClusteredLighting(this, config);
  }

  public _getClusteredLightingBuffers(): ClusteredLightingBuffers | null {
    return getSceneClusteredLightingBuffers(this);
  }

  public _runVelocityPass(config: WebGPURenderFrameConfig): void {
    runSceneVelocityPass(this, config);
  }

  public _runPostProcessing(
    config: WebGPURenderFrameConfig,
    overrideSourceView?: GPUTextureView,
    overrideSourceTexture?: GPUTexture | null,
  ): void {
    runScenePostProcessing(
      this,
      config,
      overrideSourceView,
      overrideSourceTexture,
    );
  }

  _executeDebugDepthOverlay(config: WebGPURenderFrameConfig): void {
    executeSceneDebugDepthOverlay(this, config);
  }

  _executeDebugGBufferOverlay(config: WebGPURenderFrameConfig): void {
    executeSceneDebugGBufferOverlay(this, config);
  }

  _executeDebugFrustumOverlay(
    config: WebGPURenderFrameConfig,
    mode: 0 | 1,
  ): void {
    executeSceneDebugFrustumOverlay(this, config, mode);
  }

  public _executeBoundingVolumeDebugPass(
    config: WebGPURenderFrameConfig,
  ): void {
    executeSceneBoundingVolumeDebugPass(this, config);
  }

  public _executePassCommands(
    frustumCommands: CesiumFrustumCommands,
    passIndex: number,
    scene: CesiumScene,
    context: WebGPUContext,
    passState: CesiumPassState,
  ): void {
    executeScenePassCommands(
      this,
      frustumCommands,
      passIndex,
      scene,
      context,
      passState,
    );
  }

  get sceneFramebuffer(): WebGPUSceneFramebuffer | null {
    return this._sceneFramebuffer;
  }
  get oit(): WebGPUOIT | null {
    return this._oit;
  }
  get globeDepth(): WebGPUGlobeDepth | null {
    return this._globeDepth;
  }
  get depthPlane(): WebGPUDepthPlane | null {
    return this._depthPlane;
  }
  get postProcessPipeline(): WebGPUPostProcessPipeline | null {
    return this._postProcess;
  }

  destroy(): void {
    destroySceneRendererResources(this);
  }

  get isDestroyed(): boolean {
    return this._isDestroyed;
  }

  gpuCullCommands(
    commands: CesiumAnyDrawCommand[],
    context: WebGPUContext,
    cullingVolume: {
      planes: Array<{ x: number; y: number; z: number; w: number }>;
    },
    effectiveCount?: number,
  ): CesiumAnyDrawCommand[] {
    return gpuCullSceneCommands(
      this,
      commands,
      context,
      cullingVolume,
      effectiveCount,
    );
  }

  _maybeGPUCullTranslucent(
    commands: CesiumAnyDrawCommand[],
    count: number,
    config: WebGPURenderFrameConfig,
  ): { commands: CesiumAnyDrawCommand[]; count: number } {
    if (config.picking || count <= 0) {
      return { commands, count };
    }
    // The translucent gate is independent of the opaque gate and activates
    // from the translucent command count, so a
    // particle-heavy scene with 50 opaque + 5000 translucent commands
    // correctly fires the translucent cull even though the opaque
    // gate stayed off. Each frustum maintains its own hysteresis.
    // Reachable only through the explicit `always` force mode; `auto`
    // remains opaque-only characterization.
    const hint = (
      config.scene as { gpuCullingHint?: "auto" | "always" | "never" }
    ).gpuCullingHint;
    if (hint !== "always") {
      return { commands, count };
    }
    const fIdx = this._currentFrustumIndex;
    const prev = this._gpuCullTranslucentActiveByFrustum.get(fIdx) ?? false;
    const active = this._updateActivationGate(
      prev,
      count,
      WebGPUSceneRenderer.GPU_CULL_THRESHOLD_HI,
      WebGPUSceneRenderer.GPU_CULL_THRESHOLD_LO,
    );
    this._gpuCullTranslucentActiveByFrustum.set(fIdx, active);
    if (!active) {
      return { commands, count };
    }
    const cv = (config.scene as { _frameState?: { cullingVolume?: unknown } })
      ?._frameState?.cullingVolume as
      | { planes: Array<{ x: number; y: number; z: number; w: number }> }
      | undefined;
    if (!cv || !cv.planes || cv.planes.length === 0) {
      return { commands, count };
    }
    // `gpuCullCommandsForTranslucent` records a `beginComputePass` on the
    // frame encoder, exactly like the opaque cull and the HiZ/sort compute
    // dispatches above. Calling it while the scene render pass is still open
    // is a "CommandEncoder is locked while RenderPassEncoder is open"
    // validation error that invalidates the whole command buffer, and this
    // call site runs while that pass is open. Bracket it the same way the
    // opaque cull does: end the current pass, dispatch, then resume the
    // scene pass (loadOp:load) so the caller's OIT accumulation / alpha sort
    // continues on an unbroken framebuffer.
    const wgpuCtx = config.context;
    wgpuCtx.endCurrentRenderPass?.();
    const filtered = this.gpuCullCommandsForTranslucent(
      commands,
      wgpuCtx,
      cv,
      count,
    );
    this._resumeScenePass(wgpuCtx);
    if (filtered === commands) {
      return { commands, count };
    }
    return { commands: filtered, count: filtered.length };
  }

  gpuCullCommandsForTranslucent(
    commands: CesiumAnyDrawCommand[],
    context: WebGPUContext,
    cullingVolume: {
      planes: Array<{ x: number; y: number; z: number; w: number }>;
    },
    effectiveCount: number,
  ): CesiumAnyDrawCommand[] {
    return gpuCullSceneCommandsForTranslucent(
      this,
      commands,
      context,
      cullingVolume,
      effectiveCount,
    );
  }

  _updateActivationGate(
    active: boolean,
    count: number,
    hi: number,
    lo: number,
  ): boolean {
    if (active) return count >= lo;
    return count >= hi;
  }

  _filterByHiZVisibility(
    commands: CesiumAnyDrawCommand[],
    count: number,
  ): CesiumAnyDrawCommand[] {
    return filterSceneByHiZVisibility(this, commands, count);
  }

  _applySortedOrder(
    commands: CesiumAnyDrawCommand[],
    count: number,
  ): CesiumAnyDrawCommand[] {
    return applySceneSortedOrder(this, commands, count);
  }

  getGpuSortConsumeSnapshot(): GpuSortDebugCapture | null {
    return getSceneGpuSortConsumeSnapshot(this);
  }

  _dispatchHiZForNextFrame(
    context: WebGPUContext,
    commands: CesiumAnyDrawCommand[],
    count: number,
    frustumCommands?: CesiumFrustumCommands,
  ): void {
    dispatchSceneHiZForNextFrame(
      this,
      context,
      commands,
      count,
      frustumCommands,
    );
  }

  _dispatchGPUSortKeys(
    context: WebGPUContext,
    commands: CesiumAnyDrawCommand[],
    count: number,
  ): boolean {
    return dispatchSceneGPUSortKeys(this, context, commands, count);
  }

  getContainmentStats(): ReturnType<typeof getSceneContainmentStats> {
    return getSceneContainmentStats(this);
  }

  getHighDensityCullStats(): ReturnType<typeof getSceneHighDensityCullStats> {
    return getSceneHighDensityCullStats(this);
  }

  _buildShadowCascadeCullStats(): ReturnType<
    typeof buildSceneShadowCascadeCullStats
  > {
    return buildSceneShadowCascadeCullStats(this);
  }

  setCpuPassProfiling(enabled: boolean): void {
    if (enabled && !this._cpuPassProfiler.enabled) {
      this._cpuPassProfiler.reset();
    }
    this._cpuPassProfiler.setEnabled(enabled);
  }

  /** Whether whole-frame CPU accounting should clock the Scene boundary. */
  get cpuPassProfilingEnabled(): boolean {
    return this._cpuPassProfiler.enabled;
  }

  /** Open the attributed ledger for one logical Scene.render invocation. */
  beginCpuSceneFrame(
    frameNumber: number,
    initialPhase: CpuScenePhaseName,
  ): number | undefined {
    return this._cpuPassProfiler.beginSceneFrame(frameNumber, initialPhase);
  }

  /** Advance the exclusive coarse Scene phase for the exact logical token. */
  setCpuScenePhase(frameNumber: number, phase: CpuScenePhaseName): boolean {
    return this._cpuPassProfiler.markScenePhase(frameNumber, phase);
  }

  /** Pair Scene.render time with the pass ledger for the same logical frame. */
  recordSceneFrameCpu(
    frameNumber: number,
    sceneRenderMs: number,
    endTimestamp?: number,
  ): boolean {
    return this._cpuPassProfiler.recordSceneFrameCpu(
      frameNumber,
      sceneRenderMs,
      endTimestamp,
    );
  }

  /** Discard an interrupted logical Scene frame without a partial sample. */
  cancelCpuSceneFrame(frameNumber: number): boolean {
    return this._cpuPassProfiler.cancelSceneFrame(frameNumber);
  }

  /**
   * Get the rolling-window per-pass CPU recording cost profile. Returns
   * empty `passes` until profiling has been enabled and at least one
   * frame has run.
   */
  getCpuPassProfile(): CpuPassProfile {
    return this._cpuPassProfiler.getStats();
  }
}
