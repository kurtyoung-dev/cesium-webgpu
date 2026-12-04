/// <reference types="@webgpu/types" />
/**
 * WebGPU Scene Renderer — Multi-frustum command execution orchestrator
 *
 * This is the WebGPU equivalent of the `executeCommands()` function in Scene.js.
 * It owns and manages all scene-level rendering resources:
 *   - WebGPUSceneFramebuffer (main color + depth + ID render targets)
 *   - WebGPUOIT (order-independent transparency)
 *   - WebGPUGlobeDepth (globe depth framebuffer for picking/clamping)
 *   - WebGPUDepthPlane (depth-only quad at ellipsoid surface)
 *   - WebGPUPostProcessPipeline (tonemapping, FXAA, custom effects)
 *
 * Derived-command variants (pick / depth-only / log-depth / velocity) are
 * produced by the centralized `WebGPUDerivedCommand` factory at the
 * renderer layer and dispatched here via `selectCommandVariant`.
 *
 * For each frustum (far to near):
 *   1. Update uniform state with frustum near/far
 *   2. Clear depth/stencil (per-frustum, preserving color)
 *   3. Execute GLOBE pass commands → GlobeDepth framebuffer
 *   4. Copy depth for shader access
 *   5. Execute TERRAIN_CLASSIFICATION pass
 *   6. Execute CESIUM_3D_TILE* passes
 *   7. Execute OPAQUE pass → main framebuffer
 *   8. Execute TRANSLUCENT pass → OIT framebuffer
 *   9. OIT composite over opaque
 *   10. Execute VOXELS, GAUSSIAN_SPLATS
 *
 * After frustum loop:
 *   - Execute OVERLAY pass (once)
 *   - Render depth plane (if enabled)
 *   - Run post-processing pipeline (if enabled)
 *
 * The command batching and sorting, the per-frustum passes, the G-buffer and
 * velocity passes, post-processing and debug overlays, GPU culling, Hi-Z and
 * GPU sort-key dispatch, and the diagnostics live in the
 * `WebGPUSceneRenderer*` companion modules; the class keeps the state and
 * delegates to them.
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
// Model edges composite inline inside `ModelPBRComplete.wgsl` through
// `applyEdgeOverlay()`, where the full per-feature gates are visible.
// Primitive shaders do not emit edge commands. A producer that adds a
// `Pass.CESIUM_3D_TILE_EDGES` command must either extend the inline stage to
// its shader family or restore a post-process composite for that pass.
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
import {
  dispatchClusteredLighting,
  getClusteredLightingBuffers,
  type ClusteredLightingBuffers,
} from "./WebGPUSceneRendererClusteredLighting.js";
import {
  execute3DTilePasses,
  type TileIndirectStatus,
} from "./WebGPUSceneRenderer3DTilePasses.js";
import { executeTranslucentPass } from "./WebGPUSceneRendererTranslucentPass.js";
import { isDeviceLost } from "./WebGPUDeviceInvalidationBus.js";
import { executeSceneCommands } from "./WebGPUSceneRendererExecuteCommands.js";
import {
  ensureDepthPlane,
  ensureResources,
} from "./WebGPUSceneRendererEnsureResources.js";
import {
  WebGPUCpuPassProfiler,
  type CpuPassProfile,
  type CpuScenePhaseName,
} from "./WebGPUCpuPassProfiler.js";
import {
  executeBatch,
  executeBatchIndirect,
  executeBatchTranslucent,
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
  executeSceneEnvironmentalEffects,
  executeSceneGlobePass,
  executeSceneOpaquePass,
  executeSceneOverlayPass,
  renderSceneDepthPlane,
  resumeSceneRendererPass,
  updateSceneFrustumUniforms,
} from "./WebGPUSceneRendererFrustumAndOpaquePasses.js";
import {
  captureSceneRefraction,
  executeSceneGBufferProducer,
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
  destroySceneRendererResources,
  filterSceneByHiZVisibility,
  getSceneGpuSortConsumeSnapshot,
  gpuCullSceneCommands,
  gpuCullSceneCommandsForTranslucent,
} from "./WebGPUSceneRendererGpuCulling.js";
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
  executeBatchTranslucent,
};
export type { WebGPURenderFrameConfig };

// --------------- Module-level helpers ---------------
// How many frames the globe pipeline prewarm keeps trying for. The context's
// init-time renderer warm lands through a dynamic import of its own, so a very
// early frame can find no renderer yet; a scene that will never have one — no
// globe, or a WebGL context — stops asking after this many.
const GLOBE_PIPELINE_WARM_MAX_ATTEMPTS = 8;

// --------------- Main class ---------------

export class WebGPUSceneRenderer {
  _isDestroyed: boolean = false;
  // Reused clone of the camera frustum for per-slice near/far and TAA jitter.
  // The persistent camera frustum is renderer-shared state; mutating its
  // cached projection made freeze/reset correctness depend on cache misses.
  _frustumScratch: object | null = null;
  _projectionJitterRestore: Float64Array | null = null;
  _infiniteProjectionJitterRestore: Float64Array | null = null;

  // Cache the context during `_executeOpaquePass` so
  // diagnostic surfaces (`getHighDensityCullStats`) can read CSM
  // renderer state without threading the context through every
  // call. The renderer is owned by a single Scene tied to a single
  // Context, so caching here is safe.
  _lastContext: WebGPUContext | null = null;

  // The per-frame scene reference lets `_resumeScenePass` and
  // `_clearDepthStencil` reach `scene._view.gBufferFramebuffer`
  // when re-opening the scene-FB render pass with the MRT slot-1
  // attachment. Stashed at the top of `executeCommands` (the only
  // method that's already wired with `config.scene`) and cleared at
  // frame end. Cheaper than threading scene through all 8+ callers of
  // the two re-open methods.
  public _scene: unknown = null;

  // Scene-level rendering resources (lazy-initialized)
  // Public underscore shared with the executeCommands helper modules.
  public _sceneFramebuffer: WebGPUSceneFramebuffer | null = null;
  // MRT framebuffer for the
  // CESIUM_3D_TILE_EDGES pass (edge color + id + packed depth + depth-
  // stencil). Lazily allocated on first frame where
  // `scene._enableEdgeVisibility` is true; it stays null otherwise to
  // avoid paying the allocation cost for scenes that don't use edges.
  // Public underscore shared with the 3D Tiles pass module.
  public _edgeFramebuffer: WebGPUEdgeFramebuffer | null = null;
  // Translucent tile classification resources. Needed when a frame produces
  // classification commands and has translucent geometry that needs depth
  // capture. They allocate eagerly during scene initialization because the
  // first-cut depth-capture path uses `copyTextureToTexture` from the
  // scene framebuffer — cheap to keep allocated.
  // Public underscore shared with the frame-reset and per-frustum helpers.
  public _translucentTileClassification: WebGPUTranslucentTileClassification | null =
    null;
  // Public underscore shared with the translucent-pass module.
  public _oit: WebGPUOIT | null = null;
  // The public Scene OIT option remains a request, while this
  // renderer-owned safety gate controls whether the currently unsafe WebGPU
  // MRT implementation may allocate or execute. Default false preserves the
  // complete alpha-blend fallback.
  public _webgpuOITEnabled: boolean = false;
  public _lastOITRequested: boolean = false;
  public _webgpuOITActiveThisFrame: boolean = false;
  // Public underscore shared with the executeCommands frustum-loop helper.
  public _globeDepth: WebGPUGlobeDepth | null = null;
  // Public underscore shared with the resource-ensure helper.
  public _depthPlane: WebGPUDepthPlane | null = null;
  // Public underscore shared with the post-frustum chain helper.
  public _postProcess: WebGPUPostProcessPipeline | null = null;
  // Fullscreen depth visualization, constructed lazily
  // on first request so production frames pay nothing.
  // Public underscore shared with the resource-ensure helper.
  public _debugDepthOverlay: WebGPUDebugDepthOverlay | null = null;
  _depthOverlayWarningLogged: boolean = false;
  // Debug overlay that visualizes the G-buffer normal texture as a fullscreen
  // blit. Constructed lazily on
  // first invocation; null when `scene.debugShowGBufferNormals` is off.
  public _debugGBufferOverlay: WebGPUDebugGBufferOverlay | null = null;
  _gbufferProducerWarnedNoDepth: boolean = false;
  // Frustum and command tint overlay, equivalent to WebGL's
  // `debugShowFrustums` / `debugShowCommands`). Lazy.
  // Public underscore shared with the resource-ensure helper.
  public _debugFrustumOverlay: WebGPUDebugFrustumOverlay | null = null;
  // Per-command `debugShowBoundingVolume` red-wireframe pass, equivalent to
  // SceneDebug's WebGL bounding-volume draw). Lazy; null until the first
  // frame that has a flagged command.
  public _boundingVolumeDebugPass: WebGPUBoundingVolumeDebugPass | null = null;
  // Captured during the frustum loop so the post-process debug overlay
  // can tint pixels by which frustum drew them. Reset each frame.
  // Public underscore shared with the frame-reset and per-frustum helpers.
  public _capturedFrustumRanges: { near: number; far: number }[] = [];

  // Set by `_execute3DTilePasses`
  // when it successfully runs the CLASSIFICATION_IGNORE_SHOW pass into
  // the invert FBO, meaning the depth-stencil view carries stencil
  // bits the final composite can use to split classified vs
  // unclassified tile pixels. Reset per-frame at the start of the
  // scene render loop; consumed by `_runInvertClassificationComposite`.
  // Public underscore shared with the 3D Tiles pass module. This is the
  // stencil-readiness flag for the invert composite.
  public _invertClassStencilReady: boolean = false;

  // Set by `_execute3DTilePasses` when the
  // CESIUM_3D_TILE_EDGES pass actually ran into the edge MRT
  // framebuffer and produced content. Reset per-frame; the model fragment
  // shader's inline edge stage reads it through `context._edge*View` to
  // decide whether to gate the overlay or skip.
  // Public underscore shared with the 3D Tiles pass module.
  public _edgeTexturesPopulated: boolean = false;
  // Public underscore shared with the resource-ensure helper.
  public _initialized: boolean = false;
  // Public underscore shared with the 3D Tiles pass module.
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
  // The per-frame viewport is derived from
  // `passState.viewport` when present, else the full canvas. Used by
  // every `setViewport` / `setScissorRect` call in the scene-FB
  // render-pass setup so split-screen / sub-viewport callers see
  // their requested rectangle. WebGL takes `passState.viewport`
  // directly via `Context.uniformState.viewport`; the WebGPU
  // equivalent threads through this cached quad instead of accepting
  // the BoundingRectangle each call.
  public _viewportX: number = 0;
  public _viewportY: number = 0;
  public _viewportWidth: number = 0;
  public _viewportHeight: number = 0;
  // Track the last-applied HDR mode so a runtime toggle of
  // `scene.useHDR` triggers a framebuffer recreate even when the
  // window dimensions don't change. Initial value `null` so the
  // first `update()` call always reaches `_sceneFramebuffer.update`
  // regardless of the initial HDR setting. Pipeline-cache invalidation is
  // required with the recreate; without it, pipelines have the old canvas
  // format baked in and produce validation warnings against the
  // recreated rgba16float scene FB).
  // Public underscore shared with the resource-ensure helper.
  public _lastHDR: boolean | null = null;

  // Forward+ clustered-lighting dispatcher.
  // Lazily constructed on first use (the device isn't available at
  // SceneRenderer construction time). Owns the cluster-bounds +
  // cluster-assign compute renderers + the params uniform; consumer
  // pipelines bind its public buffers at @group(4) via the chunk in
  // ClusteredLighting.wgsl.
  //
  // Inert when scene.clusteredLightingEnabled === false or when zero
  // lights are configured — the dispatcher returns activeLightCount=0
  // and the consumer FS chunk early-outs without touching the storage
  // buffers.
  // Public underscore so `WebGPUSceneRendererClusteredLighting` can construct
  // and read it through the `ClusteredLightingHost` surface, matching the
  // other scene-renderer helper hosts such as `_postProcess` and
  // `_sceneFramebuffer`.
  public _clusteredLightingDispatcher: WebGPUClusteredLightingDispatcher | null =
    null;
  // Track the previous MSAA sample count so the
  // scene framebuffer recreate path AND the render bundle cache
  // invalidation both fire when `scene.msaaSamples` changes. The
  // bridge in `prepareFrame` writes `context._msaaSamples`; that
  // value alone doesn't trigger a recreate because the framebuffer
  // already exists at the old sample count.
  // The initial value is `1`, not null, so the first
  // frame after the bridge re-enable correctly detects the
  // 1→4 transition and triggers framebuffer recreate + bundle
  // invalidation. A null sentinel would skip the change detection
  // on the very frame the bridge first takes effect.
  public _lastMsaaSamples: number = 1;
  // Frames the globe pipeline prewarm has been attempted on. Bounded so a
  // scene that never produces a warmable globe stops asking.
  _globePipelineWarmAttempts: number = 0;
  _depthPlaneWarned: boolean = false;

  // ── Debug log-once guards (pragma-stripped in production) ──
  // `_renderPassRedirectLogged` is public so the render-pass-redirect module
  // can read and write it through the
  // host interface. Production builds strip the declaration along
  // with the pragma block; the new module's reads/writes are also
  // inside their own pragma blocks, so production never touches the
  // field. Visibility is TS-only — no runtime cost difference.
  //>>includeStart('debug', pragmas.debug);
  _execDebugLogged: boolean = false;
  _debugLogged: boolean = false;
  _postInitDebugLogged: boolean = false;
  public _renderPassRedirectLogged: boolean = false;
  // Public so the post-frustum chain can read and write through the host
  // interface. The field declaration stays inside
  // the surrounding pragma block.
  public _ppDebugLogged: boolean = false;
  _globeValidationDone: boolean = false;
  _globePassRPLogged: boolean = false;
  _globeCountLogged: boolean = false;
  _globeCountLogFrame: number = -1;
  _globePassLastLog: number = 0;

  //>>includeEnd('debug');

  // Runtime state shared with the frustum-loop helper through public
  // underscore fields.
  public _currentFrustumIndex: number = 0;
  // Public underscore shared with the translucent-pass module.
  public _deferredOITSplats: {
    commands: CesiumAnyDrawCommand[];
    count: number;
  } | null = null;
  // Opt-in Gaussian-splat weighted-sum-rendering deferral to OIT. It defaults
  // to false for WebGL parity. WebGL executes Gaussian splats inline in the scene
  // pass (`GaussianSplatPrimitive.js` pushes its DrawCommand — depthTest on,
  // depthMask off, premultiplied-alpha blend — into `commandList`; the splat
  // pass draws it right after opaque and never routes it through OIT). Deferral
  // sends splats carrying an `_oitPipeline` to translucent OIT accumulation.
  // `executeTranslucentPass` returns early when a frame has no translucent
  // commands, which is common for a bare globe with splats, so the armed path
  // also carries a never-drop seatbelt that executes deferred splats.
  public _splatOITDeferral: boolean = false;
  // Per-frustum opaque-pass readback slots. Each frustum dispatches against its own
  // culler instance and stores its readback under its own frustum
  // index, so multi-frustum scenes (typical with log-depth) get full
  // GPU cull benefit without sibling frustums overwriting one another.
  _lastCullResultsByFrustum: Map<number, GPUCullResults> = new Map();
  // Guard each frustum's in-flight readback. The GPU culler's staging buffer is
  // mapped with `mapAsync` while `readResults`
  // resolves; re-running `prepareReadback` (copyBufferToBuffer into that
  // staging buffer) on the next frame while it is still mapped raises
  // "[Buffer] used in submit while mapped", invalidating the whole command
  // buffer → dense-scene black screen. Mirrors `_hiZReadbackInFlight`.
  _gpuCullReadbackInFlight: Set<number> = new Set();
  // A separate readback slot for the translucent pass ensures
  // its readback (keyed on the translucent command count) doesn't
  // race / mismatch with the opaque pass's. Same 1-frame latency
  // contract.
  _lastCullResultsTranslucent: GPUCullResults | null = null;
  _gpuCullFilterPoolTranslucent: CesiumAnyDrawCommand[] = [];
  // Reusable filter output array for
  // `gpuCullCommands`. Allocating a fresh `[]` every frame at high
  // density (10K+ commands) creates GC pressure; the consumer
  // (`_executeOpaquePass`) reads the result synchronously and
  // immediately, so we can hand back the same array next frame
  // after `length = 0`. Two separate pools — gpuCuller for the
  // frustum filter, _hiZFilterPool below for the occlusion filter —
  // because both can be active in the same frame and the second's
  // input is the first's output.
  _gpuCullFilterPool: CesiumAnyDrawCommand[] = [];
  _gpuCullingRequestedMode: "auto" | "always" | "never" = "never";

  // Threshold-gated HiZ occlusion state.
  //
  // Activates only when the opaque batch reaches `_hiZThreshold` (much
  // higher than the gpuCuller threshold of 256, since HiZ pays for an
  // additional depth-pyramid build + occlusion test). Designed for the
  // 10K+ models density target.
  //
  // Pattern: each frame, if a previous-frame visibility readback is
  // available, filter this frame's opaque commands against it. After
  // the opaque pass writes depth, dispatch the build-pyramid + test
  // for the NEXT frame and queue the readback. The 1-frame latency
  // matches `gpuCullCommands` and is acceptable for dense scenes.
  //
  // SOA scratch is allocated lazily at first use sized to the largest
  // count seen so far; GC churn matters when this runs every frame.
  public static readonly HI_Z_THRESHOLD = 2000;
  public static readonly HI_Z_THRESHOLD_HI = 2400;
  public static readonly HI_Z_THRESHOLD_LO = 1600;
  // Renderer-owned consumer activation flag, disabled by default. Keeping
  // this per instance prevents one scene's diagnostic toggle from changing
  // another scene/context and makes visibility consumption an explicit opt-in.
  //
  // The Hi-Z pyramid build + OcclusionTest dispatch + async readback run
  // whenever the density gate is active; when this flag is true the visibility
  // result is allowed to drop occluded commands.
  //
  // The pyramid must not use `context.depthOnlyTextureView`: the WebGPU scene
  // never writes that default depth texture because post-process rendering
  // targets `_sceneFramebuffer`. Reading its clear value of 1.0 would make the
  // whole pyramid all-far, so `sphereNearZ > maxHiZ` could never hold and the
  // hit ratio would stay at zero. A mip off-by-one or four-corner background
  // bleed can only under-cull because sky overhang produces maxHiZ=1.0; those
  // cases remain conservative and cannot hide visible geometry.
  // `_dispatchHiZForNextFrame` therefore sources
  // `_sceneFramebuffer.depthSampleableView` (the same MSAA-resolved
  // sampleable depth velocity/AO/DoF bind), and the dispatcher picks the
  // texture_2d<f32> mip-0 pipeline for the r16float MSAA-resolved view vs the
  // texture_depth_2d pipeline for single-sample.
  //
  // `probe-fork41-occlusion-v2.mjs` measures an occludable scene with a
  // wide near "lid" over 2500 cubes it fully hides) culls the cubes
  // (hitRatio 1.0, hiZFiltered 397/992897) and the consume-ON image is
  // 0.007% different from GPU-cull-forced-off; the dropped cubes are hidden,
  // so the visible result is unchanged. The sky-overhanging tall-box scene in
  // `probe-fork41-occlusion.mjs` checks that the conservative case does not
  // false-cull. Toggle the consumer for A/B comparisons through
  // `setHiZConsumeEnabled` / `CesiumDebug.hiZConsume`.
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
  // Per-frustum gate state.
  _hiZActiveByFrustum: Map<number, boolean> = new Map();
  // HiZ effectiveness counters.
  _hiZDispatchCount: number = 0;
  _hiZLastInput: number = 0;
  _hiZLastFiltered: number = 0;
  // Public by the file's underscore convention because the device-invalidation
  // callback in WebGPUSceneRendererEnsureResources resets them through the
  // EnsureResourcesHost shape.
  public _hiZAllocated: boolean = false;
  public _hiZAllocatedFor = { width: 0, height: 0, capacity: 0 };
  _hiZSphereSoA: {
    centerX: Float32Array;
    centerY: Float32Array;
    centerZ: Float32Array;
    radius: Float32Array;
    capacity: number;
  } | null = null;
  // Last successful HiZ readback. `count` lets us only filter when
  // this frame's opaque count matches — order shifts can mis-classify
  // a few commands but for the dense-static-scene target the prior
  // frame is a good predictor.
  _lastHiZVisibility: { flags: Uint32Array; count: number } | null = null;
  // True while a readback Promise is in flight; prevents stacking
  // duplicate readback calls per frame.
  _hiZReadbackInFlight: boolean = false;
  _hiZConsumedThisFrame: boolean = false;
  // Reusable filter output for
  // `_filterByHiZVisibility`. Same lifetime model as
  // `_gpuCullFilterPool` above.
  _hiZFilterPool: CesiumAnyDrawCommand[] = [];

  // Threshold-gated GPU sort-key generation. It produces packed 64-bit keys
  // (`sortKeysHigh`, `sortKeysLow`, and command indices), feeds the bitonic
  // sort pipeline, and queues the tagged readback consumed below.
  //
  // Threshold is intentionally high (5000) — JS sort is faster than
  // dispatch+readback round-trip below this density. SOA scratch is
  // allocated lazily, sized to the largest count seen.
  public static readonly GPU_SORT_KEYS_THRESHOLD = 5000;
  public static readonly GPU_SORT_KEYS_THRESHOLD_HI = 6000;
  public static readonly GPU_SORT_KEYS_THRESHOLD_LO = 4000;
  // Per-frustum gate state.
  _gpuSortActiveByFrustum: Map<number, boolean> = new Map();
  // Public for the same reason as the Hi-Z allocation epoch above.
  public _sortKeysAllocatedFor: number = 0;
  _sortKeysSoA: {
    distanceSquared: Float32Array;
    renderLayers: Uint32Array;
    sortPriorities: Uint32Array;
    materialSortIds: Uint32Array;
    capacity: number;
  } | null = null;
  _sortKeysDispatches: number = 0;
  // Sorted-indices readback state.
  // `_lastSortedIndices` is the most-recent decoded readback; the
  // consumer reorders the opaque command list using it (1-2 frame
  // latency via the dispatcher's deferred-readback ring, which handles
  // map-vs-submit races internally — no consumer-level in-flight flag).
  // The readback carries the compaction map so the permutation indexes the
  // original command array, not the compacted SOA. Canonical-distance
  // dispatches require every command to be encodable, so this map is identity
  // and `skipped` is empty today; retaining both fields keeps delayed readback
  // tags self-describing and backwards-compatible with existing probes.
  // `originalCount` gates staleness (only apply when this frame's opaque
  // count matches, same 1-frame-latency contract as HiZ/gpuCull).
  _lastSortedIndices: {
    indices: Uint32Array;
    count: number;
    originalCount: number;
    compactedToOriginal: Uint32Array;
    skipped: number[];
  } | null = null;
  // Reusable output for `_applySortedOrder` — same pooled-lifetime model
  // as `_hiZFilterPool` / `_gpuCullFilterPool` (consumed synchronously
  // inside executeBatch, never retained across frames).
  _sortOrderPool: CesiumAnyDrawCommand[] = [];
  // Reusable compaction scratch (grown on demand). Rebuilt every
  // dispatch; the valid slice + skipped list are copied into the
  // readback's `_lastSortedIndices` so this can be reused next frame.
  _sortCompactionScratch: {
    compactedToOriginal: Uint32Array;
    skipped: number[];
  } | null = null;
  // Consumer-side activation has three modes matching
  // `Scene.gpuCullingHint` semantics:
  //   - "auto":  explicit threshold-characterization mode. The consumer applies
  //              the GPU front-to-back permutation whenever the per-frustum
  //              opaque-command-count gate (`gpuSortActive`, hysteresis
  //              GPU_SORT_KEYS_THRESHOLD_HI/LO) is active. This is the
  //              live path; the count threshold is the heuristic, so no
  //              extra flag is needed for a dense scene to benefit.
  //   - "always": force-apply whenever a readback exists for comparisons.
  //   - "never" (default): force-off; neither the sort producer nor consumer
  //              runs. This avoids ending the render pass, uploading keys,
  //              sorting, and mapping a readback whose result cannot be used.
  // Reordering opaque commands is output-invariant (depth test resolves
  // overlap) so every mode is byte-neutral for the final image; the mode
  // only trades early-Z efficiency. `_hiZConsumeEnabled`, a sibling consumer,
  // is also explicitly opt-in while identity hazards remain.
  // Toggle via `setGpuSortConsumeMode` / `setGpuSortConsumeEnabled` /
  // `CesiumDebug.gpuSortConsume`.
  _gpuSortConsumeMode: "auto" | "always" | "never" = "never";
  // Consumer diagnostic counters surfaced through `getHighDensityCullStats`.
  _sortConsumeApplied: number = 0;
  _sortConsumeSkipped: number = 0;
  _sortConsumeAppliedThisFrame: boolean = false;
  // Debug-only capture of the last dispatched compacted SOA + readback,
  // for the acceptance probe to verify the GPU order matches the CPU
  // comparator. Populated only under the debug pragma.
  _gpuSortDebugCapture: GpuSortDebugCapture | null = null;

  // Track the device-invalidation unsubscribe so
  // re-calls to `_ensureResources` don't stack duplicate subscribers.
  // Public underscore shared with the resource-ensure helper.
  public _deviceInvalidationUnsub: (() => void) | null = null;

  // CPU-side per-pass recording-cost profiler. Disabled by default;
  // toggle via `setCpuPassProfiling(true)`
  // (or `CesiumDebug.cpuPassCost(true)`). Shared with the frustum-loop
  // slice via the host interface so per-frustum sub-passes accumulate
  // into per-frame buckets.
  public _cpuPassProfiler: WebGPUCpuPassProfiler = new WebGPUCpuPassProfiler(
    false,
  );

  // Lazy initialization.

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

  // ─── GPU Frustum Culling ───

  // Each dispatcher uses high and low hysteresis thresholds plus a state flag.
  // Activation requires the high threshold; deactivation requires a count
  // below the low threshold. Between them the previous state holds. This prevents
  // dispatch flap when the command count oscillates around a single
  // threshold (typical with LOD / tile streaming at the boundary).
  // The previous single thresholds are kept as `_THRESHOLD` aliases
  // so external diagnostics that read them keep working.
  /** Minimum command count before GPU culling is worth the overhead */
  public static readonly GPU_CULL_THRESHOLD = 256;
  public static readonly GPU_CULL_THRESHOLD_HI = 384;
  public static readonly GPU_CULL_THRESHOLD_LO = 192;
  // Each frustum's gate evolves from its own previous-frame state instead of
  // racing with sibling frustums. Map keyed by frustum index. Stays
  // small (typical 1-4 entries).
  // The translucent path has its own gate based on translucent command count,
  // not opaque count. A particle-heavy scene with 50
  // opaque and 5000 translucent commands therefore activates translucent GPU
  // culling even when the opaque count is below the high threshold.
  _gpuCullActiveByFrustum: Map<number, boolean> = new Map();
  _gpuCullTranslucentActiveByFrustum: Map<number, boolean> = new Map();
  // Effectiveness counters include cumulative dispatch count and last-frame
  // totals. `_lastFrameInput` and `_lastFrameFiltered` accumulate across
  // frustums within a frame so multi-frustum scenes
  // see the cumulative cull effect, not just the last frustum's slice.
  // `_translucentDispatchCount` separately tracks translucent path.
  _gpuCullDispatchCount: number = 0;
  _gpuCullTranslucentDispatchCount: number = 0;
  _gpuCullLastInput: number = 0;
  _gpuCullLastFiltered: number = 0;
  _gpuCullLastTranslucentInput: number = 0;
  _gpuCullLastTranslucentFiltered: number = 0;
  // Frame counter to detect frame transitions and reset per-frame
  // accumulators (the existing per-frustum counters need to clear
  // when a new frame starts so multi-frustum sums don't accumulate
  // across frames).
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
    if (colorFormatChanged || msaaChanged) {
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
    executeSceneCommands(this, config);
  }
  // --- Pick pass: render to offscreen pick framebuffer ---

  /**
   * Execute the pick pass — renders all pickable commands to the pick
   * framebuffer using pick color output. The pick FBO info comes from
   * config.passState.framebuffer (set by WebGPUPickFramebuffer.begin()).
   *
   * During the pick pass, primitives push their pick commands (with pick
   * shaders that output pick color) to the commandList. We render those
   * commands to the pick FBO so readback can identify picked objects.
   *
   * Environment commands (sky, sun, moon, atmosphere) are skipped since
   * they do not generate pick IDs.
   */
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

  // --- Frustum state ---

  // Public underscore shared with the pick-pass module and the in-file callers.
  public _updateFrustumUniforms(
    uniformState: CesiumUniformState,
    near: number,
    far: number,
    scene: CesiumScene,
  ): void {
    updateSceneFrustumUniforms(this, uniformState, near, far, scene);
  }

  /**
   * Resume the scene-framebuffer render pass with `loadOp: "load"` on both
   * color and depth attachments — used after operations that must end the
   * pass to read the underlying textures (globe-depth copy, OIT depth peel,
   * 3D-tile depth update, edge MRT redirect, etc.). Mirrors the canvas-side
   * `resumeDefaultRenderPass`, but targets the scene framebuffer so that
   * downstream commands keep accumulating into the scene color + depth
   * textures the post-process chain reads from. Without this, every
   * intra-frame pass-end fell through to `resumeDefaultRenderPass`, which
   * re-opens the canvas swap-chain pass — silently redirecting all
   * subsequent draws away from the scene framebuffer and producing an
   * all-black canvas because the post-process chain blits an empty FB.
   */
  // Public underscore shared with the 3D Tiles pass module and in-file callers.
  public _resumeScenePass(context: WebGPUContext): void {
    resumeSceneRendererPass(this, context);
  }

  /**
   * Demand-driven resolve-on-consume for scene color. Scene-framebuffer
   * segments open without a `resolveTarget`
   * (`getColorAttachments({ resolve:false })`), so the multisampled color is no
   * longer resolved eagerly at every `pass.end()`, avoiding approximately ten
   * resolves per frame. Instead every resolved-color consumer (refraction capture,
   * OIT composite, invert-classification composite, bounding-volume debug, and
   * always the pre-post-process blit) calls this immediately before reading
   * `colorTarget.getColorTextureView(0)` / `context._sceneColorView`.
   *
   * Idempotent + conservative:
   * - `_msaaSamples <= 1` → no resolve target exists, and the resolve view is
   *   the attachment view, so this is inert and the non-multisampled path is
   *   unchanged.
   * - `_sceneColorResolvePending === false` → nothing has drawn to the scene FB
   *   since the last resolve; skip (this is what keeps a write-consumer's
   *   output — e.g. the fallback invert composite that draws into the
   *   single-sample resolve view — from being stomped by a redundant re-resolve
   *   before post-process, since `resumeDefaultRenderPass` opens the canvas
   *   pass and never re-dirties scene color).
   *
   * The resolve is a raw zero-draw pass on the frame command encoder (mirrors
   * `WebGPUSceneFramebuffer._clearTarget`) so it never touches the context's
   * tracked pass state (`_activePassTarget` / canvas-demand bookkeeping).
   *
   * @param context - The active WebGPU context.
   */
  public _ensureSceneColorResolved(context: WebGPUContext): void {
    ensureSceneRendererColorResolved(this, context);
  }

  // Public underscore shared with the frustum-loop helper.
  public _clearDepthStencil(context: WebGPUContext): void {
    clearSceneDepthStencil(this, context);
  }

  // Globe pass with GlobeDepth integration.

  // Public underscore shared with the frustum-loop helper.
  public _executeGlobePass(
    frustumCommands: CesiumFrustumCommands,
    config: WebGPURenderFrameConfig,
  ): void {
    executeSceneGlobePass(this, frustumCommands, config);
  }

  // --- 3D Tiles passes ---

  // Public because the frustum loop delegates this pass through the renderer.
  public _execute3DTilePasses(
    frustumCommands: CesiumFrustumCommands,
    config: WebGPURenderFrameConfig,
    onAfterTileMainPass?: () => void,
  ): void {
    // Preserve the renderer entry point while delegating the pass implementation.
    execute3DTilePasses(this, frustumCommands, config, onAfterTileMainPass);
  }

  // --- Opaque pass ---

  // Public because the frustum loop delegates this pass through the renderer.
  public _executeOpaquePass(
    frustumCommands: CesiumFrustumCommands,
    config: WebGPURenderFrameConfig,
  ): void {
    executeSceneOpaquePass(this, frustumCommands, config);
  }

  // --- Translucent pass (with OIT integration) ---

  // Public because the frustum loop delegates this pass through the renderer.
  public _executeTranslucentPass(
    frustumCommands: CesiumFrustumCommands,
    config: WebGPURenderFrameConfig,
  ): void {
    // Preserve the renderer entry point while delegating the pass implementation.
    // The extracted function reaches back via the `TranslucentPassHost`
    // interface for `_oit` (read) and `_deferredOITSplats` (read +
    // null on consume).
    executeTranslucentPass(this, frustumCommands, config);
  }

  // --- Overlay pass ---

  // Public because the post-frustum chain delegates this pass through the renderer.
  public _executeOverlayPass(
    frustumCommandsList: CesiumFrustumCommands[],
    config: WebGPURenderFrameConfig,
  ): void {
    executeSceneOverlayPass(this, frustumCommandsList, config);
  }

  // --- Depth plane ---

  /** Reserve exact per-frustum uniform slices before encoding any draw. */
  _beginDepthPlanePass(
    config: WebGPURenderFrameConfig,
    maximumDraws: number,
  ): void {
    beginSceneDepthPlanePass(this, config, maximumDraws);
  }

  // Public because the frustum loop delegates this pass through the renderer.
  public _renderDepthPlane(
    config: WebGPURenderFrameConfig,
    passKind: WebGPUDepthPlanePassKind,
  ): void {
    renderSceneDepthPlane(this, config, passKind);
  }

  // --- Environmental effects (clouds, SSR, weather) ---

  /**
   * Execute environmental effects that composite onto the rendered scene.
   * These display-space effects run after the main post-processing pass. Each
   * effect reads scene color and depth and composites its result.
   *
   * Order: Procedural Clouds → SSR → Weather Particles
   * - Clouds are behind geometry (atmosphere-level)
   * - SSR modifies surface reflections
   * - Weather is in front (camera-relative particles)
   */
  // Public because the post-frustum chain delegates this pass through the renderer.
  public _executeEnvironmentalEffects(
    config: WebGPURenderFrameConfig,
    cloudFrame: EnvironmentalCloudFrameOutcome,
  ): void {
    executeSceneEnvironmentalEffects(this, config, cloudFrame);
  }

  /**
   * Reconstructs screen-space normals from scene depth into
   * `view.gBufferFramebuffer` when the primary pipelines do not populate it.
   *
   * In multiple-render-target mode, per-shader `@location(1)` outputs from
   * converted globe, ellipsoid, and glTF model primitives are the source of
   * truth. The compute producer must not overwrite those fragment values.
   *
   * The compute producer is therefore skipped when that mode is active and
   * the G-buffer is allocated. Three implications follow:
   *
   *   - Pixels covered by an MRT-emitting pipeline (globe + ellipsoid +
   *     Model) keep their real per-fragment data.
   *   - Pixels covered by placeholder pipelines (`writeMask: 0`
   *     on slot 1: sky, billboards, labels, points, etc.) keep the
   *     loadOp=clear sentinel (0,0,0,1).
   *   - The AO / SSR / contact-shadow consumers already check
   *     `length(xyz) < 0.01` and fall back to their own depth-derived
   *     path for sentinel pixels — no consumer change needed.
   *
   * The post-frustum chain calls this after the scene render pass closes and
   * before invert classification, velocity, and post-processing.
   */
  public _executeGBufferProducer(config: WebGPURenderFrameConfig): void {
    executeSceneGBufferProducer(this, config);
  }

  // Models consume edges in their inline fragment stage; primitive shaders do
  // not currently emit edges. A future non-model edge emitter must either add
  // an equivalent inline stage to its shader family or restore a post-process
  // composite.

  // The depth-sample classifier draws translucent tile classification
  // directly into scene color, so there is no accumulation target to
  // composite afterward.

  // --- InvertClassification composite ---

  /**
   * Pairs with the framebuffer redirect in {@link _execute3DTilePasses}. When
   * the redirect is
   * active, 3D-tile pixels go into `InvertClassification.classifiedTexture`
   * instead of scene color; this method composites them back onto the
   * resolved scene color view so the frame has tiles in the final image.
   *
   * Runs after the main scene render pass ends, which is required
   * because the composite targets the single-sample resolved view
   * (`colorTarget.getColorTextureView(0)`) and the MSAA attachment
   * only resolves on pass end. Wrapped in end/resume so post-process
   * continues to see the scene pass active on resume.
   *
   * No-op when InvertClassification is disabled or not ready — the
   * tile pass went to the default path and scene color already has
   * the tiles in place.
   */
  // Public because the post-frustum chain delegates this pass through the renderer.
  public _runInvertClassificationComposite(
    config: WebGPURenderFrameConfig,
  ): void {
    runSceneInvertClassificationComposite(this, config);
  }

  // --- KHR_materials_transmission refraction capture ---

  /**
   * Captures opaque-only scene color into the scene framebuffer's refraction
   * target so transmissive model primitives drawn in the translucent pass can sample the
   * scene behind them without their own contribution. Runs once per
   * frustum, between the opaque/voxels/splats passes and the
   * TRANSLUCENT pass. Gated on `context._sceneHasTransmission` (set
   * by `WebGPUModelRenderer` when a transmissive primitive emits a
   * command this frame); frames with no transmissive content pay
   * zero cost.
   *
   * Implementation: end the current scene render pass, copy scene
   * color → refraction texture via `copyTextureToTexture` (same-
   * format blit), publish the refraction view on the context for
   * the model bind-group rebuilder to pick up, then resume the scene
   * pass. MSAA scenes use the resolved color (returned by
   * `colorTarget.getColorTexture` when a resolve target exists).
   *
   * Multi-frustum scenes capture once per frustum: each frustum's
   * transmissive draws see that frustum's opaque backdrop. The
   * refraction texture is overwritten between frustums so the
   * latest capture wins; for transmission, that's correct because
   * a glass surface in frustum N should refract content drawn up
   * to frustum N (the per-frustum opaque writes accumulate into
   * the same scene color across frustums in the WebGPU pipeline).
   */
  // Public because the frustum loop delegates this pass through the renderer.
  public _captureRefractionScene(config: WebGPURenderFrameConfig): void {
    captureSceneRefraction(this, config);
  }

  // --- TAA velocity pass ---

  /**
   * Writes per-pixel motion vectors for models.
   *
   * Walks the frustum command lists, collects every command carrying a
   * `velocityCommand` slot (attached by `WebGPUModelRenderer` when
   * `frameState.taaEnabled === true` and the primitive is opaque/mask),
   * and dispatches them into a dedicated `rg16float` render pass that
   * shares the scene framebuffer's depth attachment in read-only mode. The
   * resulting velocity texture is consumed by the TAA effect at
   * `@binding(5) motionTex`; TAA prefers per-pixel velocity
   * over depth reprojection when the sample is non-zero, falling back
   * to depth reprojection for static pixels (sky, terrain).
   *
   * Architecture rationale: a separate pass instead of single-pass MRT
   * because the main scene pass is shared by globe / primitive /
   * billboard / model pipelines, all of which would need a 2nd color
   * target slot just to satisfy WebGPU's pipeline-vs-renderpass
   * attachment-count parity rule. Routing velocity through a
   * model-only secondary pass keeps the cross-cutting cost zero.
   *
   * Translucent (BLEND) primitives are excluded by the model renderer:
   * they don't write scene depth in the color pass, so the velocity
   * pass's read-only depth attachment can't establish their visibility
   * Translucent velocity therefore requires a separate OIT-style accumulation
   * path that is not currently implemented.
   *
   * Free for static scenes: when no command carries a velocityCommand
   * (TAA off, or no models in view), the function early-exits before
   * any GPU work is queued.
   */
  // Public because the post-frustum chain delegates this pass through the renderer.
  /**
   * Per-frame hook for Forward+ clustered lighting. Walks scene lights, then
   * hands the collected list and the current view and projection matrices to
   * the clustered-lighting dispatcher. Per-model glTF lights stay excluded
   * until their model transforms can be applied before packing.
   * The dispatcher packs the WGSL light layout and records both compute passes
   * into the active command encoder.
   *
   * Called early in executeCommands (after _ensureResources, before
   * any consumer draw) so the storage buffers are ready when Model
   * PBR and lit-material consumers read them.
   *
   * Inert when scene.clusteredLightingEnabled === false OR zero
   * lights are configured — the dispatcher returns activeLightCount=0
   * and consumer FS chunks gate on that value to skip the cluster
   * read entirely.
   *
   * @private
   */
  _dispatchClusteredLighting(config: WebGPURenderFrameConfig): void {
    // The helper needs only the dispatcher and viewport dimensions exposed by
    // the minimal `ClusteredLightingHost` surface.
    dispatchClusteredLighting(this, config);
  }

  /**
   * Public accessor for the clustered-lighting dispatcher's GPU buffers.
   * Model PBR and lit-material pipelines use these handles in their bind
   * groups.
   *
   * Returns null when the dispatcher hasn't been constructed yet
   * (first frame before any executeCommands call) — caller should
   * use placeholder buffers in that case.
   */
  public _getClusteredLightingBuffers(): ClusteredLightingBuffers | null {
    return getClusteredLightingBuffers(this);
  }

  public _runVelocityPass(config: WebGPURenderFrameConfig): void {
    runSceneVelocityPass(this, config);
  }

  // --- Post-processing ---

  // Public because the post-frustum chain delegates this pass through the renderer.
  public _runPostProcessing(config: WebGPURenderFrameConfig): void {
    runScenePostProcessing(this, config);
  }

  /**
   * Tier 2 debug — runs the standalone {@link WebGPUDebugDepthOverlay}
   * pass instead of the production post-process chain. Lazily constructs
   * the overlay on first invocation so production frames pay zero cost.
   * Reads camera near/far from the scene's uniform state for depth
   * linearization.
   */
  _executeDebugDepthOverlay(config: WebGPURenderFrameConfig): void {
    executeSceneDebugDepthOverlay(this, config);
  }

  /**
   * Runs the {@link WebGPUDebugGBufferOverlay} in place of the production
   * post-process chain. Samples
   * `view.gBufferFramebuffer.normalRoughnessTexture` and blits it to the
   * canvas as a normal-map visualization (.xyz * 0.5 + 0.5 → RGB).
   * Magenta sentinel for sky / depth-clear / high-gradient pixels where
   * the producer couldn't reconstruct a normal.
   *
   * Lazy-constructs the overlay on first invocation so production frames
   * pay zero cost.
   */
  _executeDebugGBufferOverlay(config: WebGPURenderFrameConfig): void {
    executeSceneDebugGBufferOverlay(this, config);
  }

  /**
   * Tier 2 debug — runs the {@link WebGPUDebugFrustumOverlay} in place of
   * the production post-process chain. Samples the scene framebuffer's
   * color + sampleable depth view, tints per pixel by frustum membership
   * (mode 0) or depth-banded palette (mode 1), and blits to the canvas.
   *
   * Its shader binds `texture_depth_2d`, so it requires the direct
   * single-sample depth view. The `r16float` conversion used for MSAA requires
   * a different binding contract.
   */
  _executeDebugFrustumOverlay(
    config: WebGPURenderFrameConfig,
    mode: number,
  ): void {
    executeSceneDebugFrustumOverlay(this, config, mode);
  }

  /**
   * Draws a red wireframe around the bounding volume of every command flagged
   * `debugShowBoundingVolume`.
   *
   * WebGPU equivalent of `Scene/SceneDebug.js#debugShowBoundingVolume`. The
   * flag flows through `GeoJsonPrimitive` and all three `Buffer*`
   * `WebGPUDrawCommand`s; this pass consumes it.
   *
   * It collects flagged commands from `frameState.commandList`; when none carry
   * the default-off flag, it
   * returns before opening any pass, so an unflagged frame is unchanged.
   *
   * Runs from the post-frustum chain, after the main scene pass has closed
   * + resolved and before `_runPostProcessing` samples the scene-color
   * texture — so the wireframe reaches the canvas through the post-process
   * blit. Draws into the resolved single-sample color view with
   * `loadOp="load"`.
   */
  public _executeBoundingVolumeDebugPass(
    config: WebGPURenderFrameConfig,
  ): void {
    executeSceneBoundingVolumeDebugPass(this, config);
  }

  // --- Pass helper ---

  // Public because the frustum loop delegates this pass through the renderer.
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

  // --- Accessors for scene-level resources ---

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

  // `WebGPUDerivedCommand` is the descriptor-variant factory. Renderers call
  // `WebGPUDerivedCommand.deriveDescriptor` and
  // `.resolveVariantPipeline` directly and attach the resulting commands on
  // `derivedCommands.*` for `selectCommandVariant` to dispatch.

  // --- Lifecycle ---

  destroy(): void {
    destroySceneRendererResources(this);
  }

  get isDestroyed(): boolean {
    return this._isDestroyed;
  }

  /**
   * GPU-cull an array of commands using compute shader frustum testing.
   * Returns a filtered array with only visible commands. Falls back to
   * returning the original array if the culler isn't ready or count is
   * below threshold.
   *
   * @param commands - Array of draw commands with boundingVolume.
   *    Only the first `effectiveCount` entries (or `commands.length`
   *    if `effectiveCount` is undefined) are inspected — supports
   *    pre-sized command arrays where the trailing slots are stale.
   * @param context - WebGPU context with gpuCuller
   * @param cullingVolume - Camera culling volume with planes[]
   * @param effectiveCount - Optional explicit valid-prefix length.
   *    This lets opaque-pass callers provide the pre-sized
   *    `frustumCommands.commands[OPAQUE]` array directly
   *    with the matching `frustumCommands.indices[OPAQUE]` count, with
   *    no per-frame slice allocation in the hot path.
   * @returns Filtered command array (may be same reference if no culling done)
   */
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

  /**
   * Gate-controlled translucent-pass GPU culling, called through the host
   * interface by the translucent-pass module. It uses a translucent-specific
   * per-frustum gate and is skipped during picking.
   *
   * Returns the original `commands` reference when the gate is off,
   * the cullingVolume is missing, or the dispatcher hasn't produced
   * a readback yet.
   */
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

  // ─── Translucent-pass GPU culling ──────────────────────────────────────

  /**
   * Threshold-gated GPU cull for the translucent pass. Mirrors the
   * opaque-pass `gpuCullCommands` shape but uses a separate readback
   * slot so the two pass-specific readbacks don't fight over
   * `_lastCullResults`. Same 1-frame latency contract.
   *
   * Skipped when the gate is inactive, no encoder is available, or
   * when no cullingVolume planes were provided.
   */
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

  // ─── Threshold hysteresis helper ───────────────────────────────────────

  /**
   * Update an activation gate with hysteresis. Returns the new
   * active state and stores it on the dispatcher. Call once per
   * frame per dispatcher with the current command count.
   *
   *   - active and below the low threshold: deactivate
   *   - inactive and at or above the high threshold: activate
   *   - otherwise               →  hold previous state
   *
   * Two-threshold design prevents single-frame flap when count
   * oscillates around the boundary (typical with LOD streaming).
   * The dispatchers themselves stay warm in either state — only
   * filter/dispatch decisions change with the gate.
   */
  _updateActivationGate(
    active: boolean,
    count: number,
    hi: number,
    lo: number,
  ): boolean {
    if (active) return count >= lo;
    return count >= hi;
  }

  // ─── Hierarchical-Z occlusion ──────────────────────────────────────────

  /**
   * Filter opaque commands against the previous-frame HiZ visibility
   * readback. No-op when the readback isn't available, when the count
   * doesn't match, or when the count is below threshold. Returns the
   * original `commands` reference unchanged in those cases.
   */
  _filterByHiZVisibility(
    commands: CesiumAnyDrawCommand[],
    count: number,
  ): CesiumAnyDrawCommand[] {
    return filterSceneByHiZVisibility(this, commands, count);
  }

  /**
   * Consumes the GPU-produced front-to-back sort order. Applies the previous
   * frame's bitonic-sort permutation to the raw opaque command
   * list, producing a reordered array that is a strict permutation of
   * the same commands (nothing added or dropped).
   *
   * The readback `indices` hold SOA slots and `compactedToOriginal` maps each
   * back to its original command index. Canonical-distance dispatches are
   * all-or-nothing, making this map identity and `skipped` empty, but the
   * tagged reconstruction remains defensive against old or in-flight
   * results. The permutation therefore indexes the ORIGINAL `commands` array.
   *
   * Only applied when this frame's opaque count matches the count the
   * dispatch saw (1-frame-latency staleness guard, same contract as
   * HiZ/gpuCull) and only when the reconstruction yields the full set —
   * any corruption (bad readback, count drift) falls back to the input
   * order, so the result is never wrong, only occasionally un-optimized.
   * Reordering opaque commands is output-invariant (depth test resolves
   * overlap), so a stale-but-valid order is harmless.
   */
  _applySortedOrder(
    commands: CesiumAnyDrawCommand[],
    count: number,
  ): CesiumAnyDrawCommand[] {
    return applySceneSortedOrder(this, commands, count);
  }

  /**
   * Debug snapshot of the last GPU sort dispatch and readback, allowing probes
   * to verify that the GPU
   * order matches the CPU comparator. Returns null in production (the
   * capture is pragma-stripped) or before the first readback.
   */
  getGpuSortConsumeSnapshot(): GpuSortDebugCapture | null {
    return getSceneGpuSortConsumeSnapshot(this);
  }

  /**
   * After the opaque pass has written depth for this frame, dispatch
   * the HiZ pyramid build + occlusion test against the current
   * commands. The visibility result is read back asynchronously and
   * applied next frame via `_filterByHiZVisibility`.
   */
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

  // ─── GPU sort keys ─────────────────────────────────────────────────────

  /**
   * Threshold-gated GPU sort-key generation, dispatched after the opaque pass
   * to overlap with rasterization. A bitonic pass sorts the generated keys and
   * returns a tagged permutation for next-frame consumption. JavaScript order
   * remains authoritative when the list cannot be represented by GPU keys.
   *
   * Returns true if a dispatch was issued, false otherwise (below
   * threshold, missing FR, no encoder, no camera state).
   */
  _dispatchGPUSortKeys(
    context: WebGPUContext,
    commands: CesiumAnyDrawCommand[],
    count: number,
  ): boolean {
    return dispatchSceneGPUSortKeys(this, context, commands, count);
  }

  // ─── High-density cull diagnostic surface ──────────────────────────────

  /**
   * Safety-policy snapshot that deliberately reads only already-owned renderer
   * and context state. Diagnostics must not trigger lazy feature-renderer,
   * culler, indirect-manager, or OIT allocation.
   */
  getContainmentStats(): ReturnType<typeof getSceneContainmentStats> {
    return getSceneContainmentStats(this);
  }

  /**
   * Snapshot of the three threshold-gated GPU dispatchers' current
   * state + per-frame effectiveness. Read by `Scene.getDebugSnapshot()`
   * as `scene.getDebugSnapshot().highDensityCull`.
   *
   * Counters reset on context destruction; the `last*` fields
   * reflect the most recent frame the dispatcher ran. `hitRatio` is
   * `(input - filtered) / input` — fraction of commands the GPU
   * filter dropped. Above 0.2 means the dispatcher is paying for
   * itself; near 0 means the gate fired but the cull found nothing
   * to drop (likely the CPU cull was already tight).
   */
  getHighDensityCullStats(): ReturnType<typeof getSceneHighDensityCullStats> {
    return getSceneHighDensityCullStats(this);
  }

  /**
   * Reads per-cascade GPU culling statistics from the cascaded-shadow-map
   * renderer's host fields and
   * format them for `getHighDensityCullStats()`. Returns zero/empty
   * shape when no CSM renderer is attached (e.g., scene without
   * `useCascadedShadowMaps`), so consumers can read the field
   * unconditionally.
   */
  _buildShadowCascadeCullStats(): ReturnType<
    typeof buildSceneShadowCascadeCullStats
  > {
    return buildSceneShadowCascadeCullStats(this);
  }

  // CPU pass profiler accessors.

  /**
   * Toggle the CPU-side per-pass recording-cost profiler. Off by default and
   * clock/allocation/state-mutation-free at its marker sites. Enable via
   * `CesiumDebug.cpuPassCost(true)` to start collecting samples.
   */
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
