/**
 * Runs the tail of `WebGPUSceneRenderer.executeCommands` after the
 * per-frustum loop has finished.
 *
 * Tail of the frame, after the per-frustum loop closes:
 *
 *   - The overlay pass, which runs once rather than per frustum.
 *   - Depth plane render (when `!clearGlobeDepth`).
 *   - Screen-space normal reconstruction and invert-classification
 *     compositing after scene depth and color are final.
 *   - The velocity pass, which collects `cmd.velocityCommand` from the model
 *     renderer when `frameState.taaEnabled === true`.
 *   - Post-processing, which is the WebGPU path that blits the scene
 *     framebuffer to the canvas.
 *   - Environmental effects composited over the post-processed canvas.
 *   - Reset of `context._sceneHasTransmission` after every consumer has read
 *     the signal established during scene update.
 * Performance finalization runs from `WebGPUContext.endFrame()` after every
 * render pass has ended and immediately before the command encoder finishes.
 *
 * @module WebGPUSceneRendererPostFrustumChain
 */

import type { WebGPUContext } from "./WebGPUContext.js";
import FeatureRendererKey from "../FeatureRendererKey.js";
import {
  beginCloudPreviewFrame,
  finishCloudPreviewFrame,
} from "./WebGPUCloudPreviewContinuity.js";
import type { WebGPUPostProcessPipeline } from "./WebGPUPostProcessPipeline.js";
import type { WebGPUSceneFramebuffer } from "./WebGPUSceneFramebuffer.js";
import type { WebGPURenderFrameConfig } from "./WebGPUSceneRenderer.js";
import { ensurePostProcessSnapshotTexture } from "./WebGPUSceneRendererEnsureResources.js";
import {
  invalidateCloudFrameMask,
  releaseCloudRegionalCoverage,
  reportCloudLifecycleError,
} from "./WebGPUProceduralCloudRenderer.js";
import {
  cloudHdrEligible,
  globeCloudFrame,
} from "./WebGPUSceneRendererGlobePreparation.js";
import { hasCanonicalDepthDemand } from "./WebGPUSceneRendererEnvironmentDemand.js";
import { isSceneCameraSubmerged } from "./WebGPUSceneRendererFrustumDepthHelpers.js";
import {
  beginResolvedCloudFrameAttempt,
  executeEnvironmentalEffects,
  finishResolvedCloudFrameAttempt,
  hasActiveEnvironmentalEffects,
  isPreparedCloudFrameOutcome,
  publishResolvedCloudFrameIbl,
  resolveCloudFramePlan,
  resolveEnvironmentalFullscreenStages,
  type CloudFrameNegativeReason,
  type CloudFrameOutcomeNegativeReason,
  type CloudFramePreparationOutcome,
  type EnvironmentalCloudFrameOutcome,
  type PreTonemapHdrEnvironmentalResult,
  type ProceduralCloudFrameRenderer,
  type ResolvedCloudFramePlan,
} from "./WebGPUSceneRendererEnvironmentalEffects.js";

export { prepareGlobeClouds } from "./WebGPUSceneRendererPrepareGlobeClouds.js";

/** SceneRenderer surface the post-frustum chain reaches back to. */
export interface PostFrustumChainHost {
  // State read by the chain.
  _postProcess: WebGPUPostProcessPipeline | null;
  _sceneFramebuffer: WebGPUSceneFramebuffer | null;
  // Production builds elide this log-once guard and all of its accesses.
  _ppDebugLogged: boolean;

  // Operations supplied by the owning renderer.
  _executeOverlayPass(
    frustumCommandsList: CesiumFrustumCommands[],
    config: WebGPURenderFrameConfig,
  ): void;
  _renderDepthPlane(
    config: WebGPURenderFrameConfig,
    passKind: "scene" | "pick",
  ): void;
  _executeEnvironmentalEffects(
    config: WebGPURenderFrameConfig,
    cloudFrame: EnvironmentalCloudFrameOutcome,
  ): void;
  // Reconstructs screen-space normals after the scene pass closes and before
  // invert-classification compositing. It is a no-op unless
  // `frameState.useDeferredLighting` is true.
  _executeGBufferProducer(config: WebGPURenderFrameConfig): void;
  _runInvertClassificationComposite(config: WebGPURenderFrameConfig): void;
  _runVelocityPass(config: WebGPURenderFrameConfig): void;
  // Draws red wireframes for commands with `debugShowBoundingVolume`. It opens
  // no pass when no command is flagged, leaving ordinary frames unchanged.
  _executeBoundingVolumeDebugPass(config: WebGPURenderFrameConfig): void;
  _runPostProcessing(
    config: WebGPURenderFrameConfig,
    overrideSourceView?: GPUTextureView,
    overrideSourceTexture?: GPUTexture | null,
  ): void;
  // Resolves multisampled scene color only when a consumer needs it;
  // `finalResolve` marks the frame's last resolve.
  _ensureSceneColorResolved(
    context: WebGPUContext,
    finalResolve?: boolean,
  ): void;
}

function asCloudFramePreparationOutcome(
  value: unknown,
): CloudFramePreparationOutcome | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const outcome = value as Partial<CloudFramePreparationOutcome>;
  if (
    (outcome.kind !== "prepared" && outcome.kind !== "negative") ||
    !outcome.plan
  ) {
    return null;
  }
  return outcome as CloudFramePreparationOutcome;
}

/** Ends a cloud frame attempt with a negative reason and returns its outcome. @private */
export function finishCloudFrameAttempt(
  attempt: unknown,
  reason: CloudFrameNegativeReason,
): CloudFramePreparationOutcome | null {
  return asCloudFramePreparationOutcome(
    finishResolvedCloudFrameAttempt(attempt, reason),
  );
}

function createCloudFrameOutcome(
  plan: ResolvedCloudFramePlan,
  renderer: ProceduralCloudFrameRenderer | null,
  preparation: CloudFramePreparationOutcome | null,
  negativeReason: CloudFrameOutcomeNegativeReason | null,
  displaySnapshotView: GPUTextureView | null = null,
  depthView: GPUTextureView | null = null,
  fullscreenStages?: EnvironmentalCloudFrameOutcome["fullscreenStages"],
): EnvironmentalCloudFrameOutcome {
  return Object.freeze({
    plan,
    renderer,
    preparation,
    negativeReason,
    displaySnapshotView,
    depthView,
    fullscreenStages,
  });
}

/**
 * Returns true when any post-frustum stage or next-frame Hi-Z consumer reads
 * the resolved single-sample scene depth (`depthSampleableView`). Default globe
 * frames with no depth-reading post-process/environmental/occlusion stages skip
 * the fullscreen `DepthResolveMSAA` render pass completely.
 */
function needsSampleableSceneDepth(
  host: PostFrustumChainHost,
  context: WebGPUContext,
  config: WebGPURenderFrameConfig,
  cloudPlan: ResolvedCloudFramePlan,
): boolean {
  if (cloudPlan.active) {
    return true;
  }
  const sceneAny = config.scene as unknown as {
    _frameState?: {
      useDeferredLighting?: boolean;
      debugShowDepthAsColor?: boolean;
      debugShowGBufferNormals?: boolean;
      debugShowFrustums?: boolean;
      debugShowCommands?: boolean;
    };
    occlusionCulling?: { enabled?: boolean };
  };
  const fs = sceneAny._frameState;
  if (
    fs?.useDeferredLighting === true ||
    fs?.debugShowDepthAsColor === true ||
    fs?.debugShowGBufferNormals === true ||
    fs?.debugShowFrustums === true ||
    fs?.debugShowCommands === true ||
    sceneAny.occlusionCulling?.enabled === true
  ) {
    return true;
  }
  const ctxAny = context as unknown as {
    _attachmentDemand?: { gbufferDemanded?: boolean };
  };
  if (ctxAny._attachmentDemand?.gbufferDemanded === true) {
    return true;
  }
  const hostAny = host as unknown as {
    _twoPhaseOcclusionEnabled?: boolean;
    _hiZAllocated?: boolean;
  };
  if (
    hostAny._twoPhaseOcclusionEnabled === true ||
    hostAny._hiZAllocated === true
  ) {
    return true;
  }
  const pp = host._postProcess;
  if (pp) {
    if (
      pp._aerialPerspectiveEffect?.enabled === true ||
      pp._aoEffect?.enabled === true ||
      pp._godRayEffect?.enabled === true ||
      pp._dofEffect?.enabled === true ||
      pp._heatShimmerEffect?.enabled === true ||
      pp._coldOpticsEffect?.enabled === true ||
      pp._taaEffect?.enabled === true ||
      pp._motionBlurEffect?.enabled === true
    ) {
      return true;
    }
    for (let i = 0; i < pp._userStages.length; i++) {
      if (pp._userStages[i].enabled) {
        return true;
      }
    }
    for (let i = 0; i < pp._libraryStages.length; i++) {
      if (pp._libraryStages[i].enabled) {
        return true;
      }
    }
  }
  const envCheckOutcome = createCloudFrameOutcome(
    cloudPlan,
    null,
    null,
    cloudPlan.active ? null : "inactive",
  );
  if (hasActiveEnvironmentalEffects(config, envCheckOutcome)) {
    return true;
  }
  return false;
}

/**
 * Attempts to resolve the multisampled scene framebuffer directly into the
 * canvas swapchain texture when no post-process, environmental, HDR, or debug
 * stage needs the intermediate single-sample scene color texture. Eliminates
 * the redundant `PostProcess-IdentityBlit` fullscreen shader pass and MSAA
 * tile store-back.
 */
function tryDirectResolveSceneColorToCanvas(
  host: PostFrustumChainHost,
  context: WebGPUContext,
  config: WebGPURenderFrameConfig,
  cloudPlan: ResolvedCloudFramePlan,
): boolean {
  if (
    context._sceneColorResolveElisionEnabled !== true ||
    (context._msaaSamples ?? 1) <= 1 ||
    context._sceneColorResolvePending !== true ||
    config.usePostProcess !== true ||
    !host._postProcess ||
    cloudPlan.active
  ) {
    return false;
  }
  const pp = host._postProcess;
  if (
    pp.hasNonInertActiveStages ||
    pp._autoExposure?.enabled ||
    (pp._frameGraph?.auxiliaryNodes.length ?? 0) > 0 ||
    (pp._identityColorMode ?? 0) !== 0
  ) {
    return false;
  }
  const sceneAny = config.scene as unknown as {
    highDynamicRange?: boolean;
    _frameState?: {
      debugShowDepthAsColor?: boolean;
      debugShowGBufferNormals?: boolean;
      debugShowFrustums?: boolean;
      debugShowCommands?: boolean;
      passes?: { postProcess?: boolean };
    };
  };
  const fs = sceneAny._frameState;
  if (
    sceneAny.highDynamicRange === true ||
    fs?.debugShowDepthAsColor === true ||
    fs?.debugShowGBufferNormals === true ||
    fs?.debugShowFrustums === true ||
    fs?.debugShowCommands === true ||
    fs?.passes?.postProcess === true
  ) {
    return false;
  }
  const presentationFormat = context._presentationFormat ?? "bgra8unorm";
  if (context._sceneColorFormat !== presentationFormat) {
    return false;
  }
  const colorTarget = host._sceneFramebuffer?.colorTarget;
  const colorTex = colorTarget?.getColorTexture?.(0);
  const canvasView = context.currentTextureView;
  const encoder = context._currentCommandEncoder;
  if (
    !colorTarget ||
    !colorTex ||
    !canvasView ||
    !encoder ||
    colorTex.width !== context.drawingBufferWidth ||
    colorTex.height !== context.drawingBufferHeight
  ) {
    return false;
  }
  const envCheck = createCloudFrameOutcome(cloudPlan, null, null, "inactive");
  if (resolveEnvironmentalFullscreenStages(config, envCheck) !== null) {
    return false;
  }
  const desc = colorTarget.createColorResolvePassDescriptor?.();
  if (!desc) {
    return false;
  }
  const attachments = desc.colorAttachments;
  if (
    !Array.isArray(attachments) ||
    attachments.length !== 1 ||
    !attachments[0]
  ) {
    return false;
  }
  context.endCurrentRenderPass?.();
  const baseAtt = attachments[0];
  const pass = encoder.beginRenderPass({
    label: "SceneFramebuffer-DirectCanvasResolve",
    colorAttachments: [
      {
        view: baseAtt.view,
        resolveTarget: canvasView,
        loadOp: baseAtt.loadOp,
        storeOp: "discard",
      },
    ],
  });
  pass.end();
  context._sceneColorResolvePending = false;
  const actual = context._attachmentDemandActual;
  if (actual) {
    actual.sceneColorResolveOpens += 1;
  }
  context.markCanvasContentWritten();
  return true;
}

/**
 * Runs the post-frustum tail of the frame. The caller is responsible for
 * completing the per-frustum loop first.
 *
 * @param host - The owning SceneRenderer.
 * @param context - The active WebGPU context (for the
 *   `_sceneHasTransmission` reset).
 * @param config - Render-frame config from `executeCommands`.
 * @param frustumCommandsList - The per-frustum command buckets the
 *   overlay pass reads.
 */
export function executePostFrustumChain(
  host: PostFrustumChainHost,
  context: WebGPUContext,
  config: WebGPURenderFrameConfig,
  frustumCommandsList: CesiumFrustumCommands[],
): void {
  // The overlay pass runs once rather than once per frustum.
  host._executeOverlayPass(frustumCommandsList, config);

  // The depth plane renders after all frustums.
  if (!config.clearGlobeDepth) {
    host._renderDepthPlane(config, "scene");
  }

  // The pass elisions of this chain (the depth resolve skipped with no
  // reader, the direct resolve to the canvas, the identity blit bypassed for
  // environmental stages) run only for a context created with
  // `pruneFrustumSliceWork`. Without it every pass below runs as listed.
  const pruneWork = context._options?.pruneFrustumSliceWork === true;

  // `scene.godRayCloudAware` is the application-set opt-in for cloud-aware god
  // rays; the engine deliberately writes it nowhere — the application is its
  // only producer. It is declared on `CesiumScene` (cesium-js-types.d.ts) so this
  // read is typed rather than an `as unknown as {…}` expando. Unset, the
  // expression is false and the cloud mask is never requested.
  const godRayEffect = host._postProcess?.godRayEffect;
  const cloudAwareRequested =
    godRayEffect?.enabled === true && config.scene.godRayCloudAware === true;
  const traversal = globeCloudFrame(config.scene, context, true);
  // Resolving the cloud plan consumes the frame's cloud request. With
  // `pruneWork` (or when traversal prepared a globe cloud frame) it is resolved
  // here, so the depth resolve can be skipped when no stage reads depth.
  const earlyCloudPlan =
    traversal?.plan ??
    (pruneWork ? resolveCloudFramePlan(config, cloudAwareRequested) : null);
  if (earlyCloudPlan && !earlyCloudPlan.active) {
    releaseCloudRegionalCoverage(
      context,
      earlyCloudPlan.view ?? config.scene._frameState.camera ?? context,
    );
  }

  // Single-sample depth is already sampleable, so its resolve is a no-op.
  // Multisampled depth is copied from sample zero by a fullscreen pass into a
  // single-sample float target used by ambient occlusion, depth of field,
  // and environmental effects. With `pruneWork` the copy is skipped when no
  // downstream consumer reads it.
  //
  // The resolve runs after the scene and globe-depth passes commit depth, and
  // before post-processing or environmental effects read it.
  const _ssceneFB = host._sceneFramebuffer as unknown as {
    resolveDepthMSAA?: (encoder: GPUCommandEncoder) => void;
  } | null;
  const _ssEncoder = (
    context as unknown as { _currentCommandEncoder?: GPUCommandEncoder }
  )._currentCommandEncoder;
  if (
    _ssceneFB?.resolveDepthMSAA &&
    _ssEncoder &&
    (earlyCloudPlan === null ||
      needsSampleableSceneDepth(host, context, config, earlyCloudPlan))
  ) {
    // A new resolve pass cannot be recorded while another render pass owns
    // the encoder. Downstream stages open the pass they need afterwards.
    context.endCurrentRenderPass?.();
    _ssceneFB.resolveDepthMSAA(_ssEncoder);
  }

  // Screen-space normal reconstruction needs final, readable scene depth, so
  // it runs after the scene pass closes. The wrapper returns immediately when
  // deferred lighting is disabled. Consumers read the resulting
  // `view.gBufferFramebuffer.normalRoughnessTexture` after this dispatch.
  host._executeGBufferProducer(config);

  // Model edges composite inline in the model fragment shader through
  // `applyEdgeOverlay()`. Primitive shaders do not emit edges, so the edge MRT
  // views remain available to the inline stage without a separate
  // post-process composite here.

  // The depth-sample classifier draws directly into scene color during the
  // per-frustum tile-classification pass. It therefore has no accumulation
  // target that needs a separate composite in this chain.

  // Invert-classification targets the single-sample resolved scene color. It
  // must run after the main scene pass ends and before tonemapping and FXAA so
  // the post-process chain sees the classified pixels.
  host._runInvertClassificationComposite(config);

  // The velocity pass collects `cmd.velocityCommand` entries into a dedicated
  // `rg16float` target while sharing scene depth read-only. It runs after scene
  // depth is committed and before temporal antialiasing reads `motionTex`. A
  // frame with no velocity commands queues no work.
  host._runVelocityPass(config);

  // Bounding-volume wireframes draw into resolved scene color after the main
  // pass closes and before post-processing blits it to the canvas. The method
  // opens no pass when no command is flagged.
  host._executeBoundingVolumeDebugPass(config);

  // Post-processing always reads the single-sample scene-color view and is the
  // WebGPU path that reaches the canvas. Resolving here keeps the default path
  // to one resolve after the frustum loop. The call is inert without
  // multisampling and when an earlier consumer already resolved the current
  // contents; omitting it would leave multisampled frames black.
  //
  // With `pruneWork`, a multisampled frame with no post-process,
  // environmental, HDR or debug stage resolves straight into the canvas
  // instead and skips the identity blit.
  //
  // This is the frame's last scene-color resolve: every stage that resumes
  // the scene pass has run above, the stages below read only the resolved
  // view, and the next frame's first scene segment clears the multisampled
  // color. The resolve therefore discards the multisampled samples, as the
  // direct resolve to the canvas does.
  const directResolvedToCanvas =
    earlyCloudPlan !== null &&
    tryDirectResolveSceneColorToCanvas(host, context, config, earlyCloudPlan);
  if (!directResolvedToCanvas) {
    host._ensureSceneColorResolved(context, true);
  }

  // Clear publication before request resolution or a starting lazy lookup. A
  // skipped, cold, failed, or culled attempt must never expose the prior mask.
  godRayEffect?.setCloudTransmittanceView(null);
  invalidateCloudFrameMask(context);

  const preTonemapHdrEligible = cloudHdrEligible(host, config);
  const cloudPlan =
    earlyCloudPlan ?? resolveCloudFramePlan(config, cloudAwareRequested);
  if (!earlyCloudPlan && !cloudPlan.active) {
    releaseCloudRegionalCoverage(
      context,
      cloudPlan.view ?? config.scene._frameState.camera ?? context,
    );
  }

  const early = traversal?.attempt ? traversal : undefined;
  if (!early) {
    beginCloudPreviewFrame(context, cloudPlan);
  }
  let cloudAttempt: unknown = early?.attempt ?? null;
  let cloudAttemptFailed = false;
  if (cloudPlan.active && !early) {
    try {
      cloudAttempt = beginResolvedCloudFrameAttempt(config, cloudPlan);
    } catch (error: unknown) {
      cloudAttemptFailed = true;
      reportCloudLifecycleError(
        context,
        "Procedural cloud attempt failed.",
        error,
      );
    }
  }
  if (!early) {
    publishResolvedCloudFrameIbl(config, cloudPlan);
  }

  let cloudRenderer: ProceduralCloudFrameRenderer | null = null;
  let cloudPreparation: CloudFramePreparationOutcome | null = null;
  let cloudDepthView = context._depthStencilView;
  let canonicalDepthResolved = false;
  let cloudNegativeReason: CloudFrameOutcomeNegativeReason | null =
    cloudPlan.active ? null : "inactive";

  // Volumetric fog, ground fog and aerial perspective read the canonical
  // merged multi-frustum log depth even when no cloud frame is active, so the
  // per-frustum depth clears leave no seam in them.
  if (
    !cloudPlan.active &&
    hasCanonicalDepthDemand(config.scene, context) &&
    context._currentCommandEncoder &&
    host._sceneFramebuffer?.resolveCloudDepth
  ) {
    context.endCurrentRenderPass?.();
    const camFrustum = config.scene.camera?.frustum as
      { near?: number; far?: number; fov?: number; width?: number } | undefined;
    const isOrthoFrustum =
      camFrustum !== undefined &&
      typeof camFrustum.fov !== "number" &&
      typeof camFrustum.width === "number";
    const resolvedDepth = host._sceneFramebuffer.resolveCloudDepth(
      context._currentCommandEncoder,
      camFrustum?.near,
      camFrustum?.far,
      isOrthoFrustum,
      true,
    );
    if (resolvedDepth) {
      cloudDepthView = resolvedDepth;
      canonicalDepthResolved = resolvedDepth !== context._depthStencilView;
    }
  }

  if (cloudAttemptFailed) {
    cloudNegativeReason = "preparation-failed";
  } else if (cloudPlan.active && !context.device) {
    cloudNegativeReason = "missing-device";
    cloudPreparation = finishCloudFrameAttempt(
      cloudAttempt,
      cloudNegativeReason,
    );
  } else if (cloudPlan.active && !context._currentCommandEncoder) {
    cloudNegativeReason = "missing-encoder";
    cloudPreparation = finishCloudFrameAttempt(
      cloudAttempt,
      cloudNegativeReason,
    );
  } else if (cloudPlan.active && !context._sceneColorView) {
    cloudNegativeReason = "missing-raw-color";
    cloudPreparation = finishCloudFrameAttempt(
      cloudAttempt,
      cloudNegativeReason,
    );
  } else if (cloudPlan.active && !context._depthStencilView) {
    cloudNegativeReason = "missing-depth";
    cloudPreparation = finishCloudFrameAttempt(
      cloudAttempt,
      cloudNegativeReason,
    );
  } else if (cloudPlan.active) {
    const readiness = early
      ? { kind: "ready" as const, renderer: early.renderer }
      : context.getFeatureRendererReadiness(
          FeatureRendererKey.PROCEDURAL_CLOUDS,
        );
    if (readiness.kind === "ready") {
      const renderer = readiness.renderer as ProceduralCloudFrameRenderer;
      if (renderer.prepareCloudFrameAndEncodeMask) {
        cloudRenderer = renderer;
        try {
          context.endCurrentRenderPass?.();
          const camFrustum = config.scene.camera?.frustum as
            | { near?: number; far?: number; fov?: number; width?: number }
            | undefined;
          const isOrthoFrustum =
            camFrustum !== undefined &&
            typeof camFrustum.fov !== "number" &&
            typeof camFrustum.width === "number";
          cloudDepthView =
            host._sceneFramebuffer?.resolveCloudDepth?.(
              context._currentCommandEncoder!,
              camFrustum?.near,
              camFrustum?.far,
              isOrthoFrustum,
              !early,
            ) ?? context._depthStencilView;
          canonicalDepthResolved = cloudDepthView !== context._depthStencilView;
          cloudPreparation = asCloudFramePreparationOutcome(
            early
              ? typeof early.result === "function"
                ? early.result(context._sceneColorView, cloudDepthView)
                : early.result
              : renderer.prepareCloudFrameAndEncodeMask(
                  context,
                  config.scene._frameState,
                  cloudAttempt,
                  context._sceneColorView,
                  cloudDepthView,
                  cloudPlan.config!,
                  cloudPlan.captureRequested,
                  preTonemapHdrEligible ? "rgba16float" : undefined,
                ),
          );
          if (cloudPreparation?.kind === "negative") {
            cloudNegativeReason =
              cloudPreparation.reason ?? "resource-not-ready";
          } else if (cloudPreparation?.kind === "prepared") {
            cloudNegativeReason = null;
          } else {
            cloudNegativeReason = "resource-not-ready";
            cloudPreparation = finishCloudFrameAttempt(
              cloudAttempt,
              "resource-not-ready",
            );
          }
        } catch (error: unknown) {
          cloudNegativeReason = "preparation-failed";
          reportCloudLifecycleError(
            context,
            "Procedural cloud preparation failed.",
            error,
          );
          try {
            cloudPreparation = finishCloudFrameAttempt(
              cloudAttempt,
              "resource-not-ready",
            );
          } catch (finalizationError: unknown) {
            reportCloudLifecycleError(
              context,
              "Procedural cloud preparation finalization failed.",
              finalizationError,
            );
          }
        }
      } else {
        cloudNegativeReason = "feature-not-ready";
        cloudPreparation = finishCloudFrameAttempt(
          cloudAttempt,
          cloudNegativeReason,
        );
      }
    } else {
      cloudNegativeReason = "feature-not-ready";
      cloudPreparation = finishCloudFrameAttempt(
        cloudAttempt,
        cloudNegativeReason,
      );
    }
  }

  const apEffect = host._postProcess?._aerialPerspectiveEffect ?? null;
  const cameraSubmerged = isSceneCameraSubmerged(config.scene) === true;
  if (apEffect) {
    const isReverseZProj =
      (context as unknown as { _reverseZ?: boolean })._reverseZ === true;
    apEffect.setCanonicalDepthView(
      canonicalDepthResolved ? (cloudDepthView ?? null) : null,
      isReverseZProj,
    );
    apEffect.setSkipPostProcessOnce(cameraSubmerged);
  }

  let cloudFrame = createCloudFrameOutcome(
    cloudPlan,
    cloudRenderer,
    cloudPreparation,
    cloudNegativeReason,
    null,
    cloudDepthView,
  );
  try {
    if (cloudPlan.captureRequested && isPreparedCloudFrameOutcome(cloudFrame)) {
      godRayEffect?.setCloudTransmittanceView(cloudPreparation!.maskView);
    }

    let preTonemapHdrResult: PreTonemapHdrEnvironmentalResult | null = null;
    let preTonemapEnvActive = false;
    let cloudMaskSettled = false;
    if (preTonemapHdrEligible) {
      const preTonemapStages = resolveEnvironmentalFullscreenStages(
        config,
        cloudFrame,
      );
      if (hasActiveEnvironmentalEffects(config, cloudFrame, preTonemapStages)) {
        const resolvedColorView =
          host._sceneFramebuffer?.colorTarget?.getColorTextureView?.(0);
        const hdrCanvas = (
          context as unknown as {
            _canvas?: { width?: number; height?: number };
          }
        )._canvas;
        const hdrW = hdrCanvas?.width ?? 0;
        const hdrH = hdrCanvas?.height ?? 0;
        if (resolvedColorView && hdrW > 0 && hdrH > 0) {
          // Aerial perspective is light scattered between the eye and the
          // opaque surface. In pre-tonemap HDR frames the environmental
          // composition applies it after the stages that shade that surface
          // and before the clouds, fog and other stages in the air or on the
          // screen, so `_runPostProcessing` does not haze them a second time.
          // Post-processing skips its own pass only when this one recorded.
          // A submerged camera looks through water, not air: no aerial
          // perspective is applied here or in post-processing.
          const ppSampler = host._postProcess?._sampler;
          const apEncoder = context._currentCommandEncoder;
          const apDepthView = cloudDepthView ?? null;
          const applyAerialPerspective =
            !cameraSubmerged &&
            apEffect?.enabled === true &&
            apEncoder &&
            ppSampler
              ? (
                  sourceView: GPUTextureView,
                  targetView: GPUTextureView,
                  targetFormat: GPUTextureFormat,
                ): boolean => {
                  if (host._postProcess?._intermediateFormat !== targetFormat) {
                    return false;
                  }
                  const outView = apEffect.execute(
                    apEncoder,
                    sourceView,
                    apDepthView,
                    ppSampler,
                    targetView,
                  );
                  if (outView !== targetView) {
                    return false;
                  }
                  apEffect.setSkipPostProcessOnce(true);
                  return true;
                }
              : undefined;
          if (cloudRenderer?.completePreparedCloudMask && cloudPreparation) {
            cloudRenderer.completePreparedCloudMask(cloudPreparation);
            cloudMaskSettled = true;
          }
          const preTonemapFrame = createCloudFrameOutcome(
            cloudPlan,
            cloudRenderer,
            cloudPreparation,
            cloudNegativeReason,
            null,
            cloudDepthView,
            preTonemapStages,
          );
          preTonemapHdrResult = executeEnvironmentalEffects(
            config,
            preTonemapFrame,
            {
              preTonemapHdr: true,
              preTonemapSourceView: resolvedColorView,
              applyAerialPerspective,
              width: hdrW,
              height: hdrH,
            },
          );
          preTonemapEnvActive = true;
        }
      }
    }

    // Post-processing performs tonemapping, FXAA, and the required
    // scene-to-canvas blit.
    //>>includeStart('debug', pragmas.debug);
    if (!host._ppDebugLogged) {
      host._ppDebugLogged = true;
      console.log(
        `[WebGPU:PostProcess] _runPostProcessing entering: ` +
          `usePostProcess=${config.usePostProcess} ` +
          `_postProcess=${!!host._postProcess} ` +
          `sceneFramebuffer=${!!host._sceneFramebuffer}`,
      );
    }
    //>>includeEnd('debug');
    // With `pruneWork`, an SDR frame whose only fullscreen work is
    // environmental stages lets those stages read the resolved scene color
    // directly and skips the identity blit and the canvas snapshot copy.
    // Without it none of the reads below are made and the bypass is off.
    const sdrEnvFullscreenStages =
      pruneWork && !directResolvedToCanvas && !preTonemapEnvActive
        ? resolveEnvironmentalFullscreenStages(config, cloudFrame)
        : null;
    const ppForBypass = host._postProcess;
    const presentationFmt = context._presentationFormat ?? "bgra8unorm";
    const resolvedColorViewForBypass =
      sdrEnvFullscreenStages !== null
        ? (host._sceneFramebuffer?.colorTarget?.getColorTextureView?.(0) ??
          null)
        : null;
    const resolvedColorTexForBypass =
      sdrEnvFullscreenStages !== null
        ? (host._sceneFramebuffer?.colorTarget?.getColorTexture?.(0) ?? null)
        : null;
    const sceneForBypass = config.scene as unknown as {
      highDynamicRange?: boolean;
      _frameState?: {
        debugShowDepthAsColor?: boolean;
        debugShowGBufferNormals?: boolean;
        debugShowFrustums?: boolean;
        debugShowCommands?: boolean;
        passes?: { postProcess?: boolean };
      };
    };
    const fsForBypass = sceneForBypass._frameState;
    const bypassIdentityBlitForEnv =
      sdrEnvFullscreenStages !== null &&
      config.usePostProcess === true &&
      ppForBypass !== null &&
      !ppForBypass.hasNonInertActiveStages &&
      !ppForBypass._autoExposure?.enabled &&
      (ppForBypass._frameGraph?.auxiliaryNodes.length ?? 0) === 0 &&
      (ppForBypass._identityColorMode ?? 0) === 0 &&
      sceneForBypass.highDynamicRange !== true &&
      fsForBypass?.debugShowDepthAsColor !== true &&
      fsForBypass?.debugShowGBufferNormals !== true &&
      fsForBypass?.debugShowFrustums !== true &&
      fsForBypass?.debugShowCommands !== true &&
      fsForBypass?.passes?.postProcess !== true &&
      context._sceneColorFormat === presentationFmt &&
      resolvedColorViewForBypass !== null &&
      resolvedColorTexForBypass !== null &&
      resolvedColorTexForBypass.width === context.drawingBufferWidth &&
      resolvedColorTexForBypass.height === context.drawingBufferHeight;

    if (!directResolvedToCanvas && !bypassIdentityBlitForEnv) {
      host._runPostProcessing(
        config,
        preTonemapHdrResult?.colorView,
        preTonemapHdrResult?.colorTexture,
      );
    }
    if (
      !cloudMaskSettled &&
      cloudRenderer?.completePreparedCloudMask &&
      cloudPreparation
    ) {
      cloudRenderer.completePreparedCloudMask(cloudPreparation);
    }

    if (!preTonemapEnvActive) {
      // Full-screen environmental stages consume either the post-processed
      // canvas snapshot or (on pure SDR no-postprocess frames) the resolved
      // scene color directly, eliminating IdentityBlit + snapshot copy.
      const fullscreenStages =
        sdrEnvFullscreenStages ??
        resolveEnvironmentalFullscreenStages(config, cloudFrame);
      let copiedSnapshotView: GPUTextureView | null = null;
      if (bypassIdentityBlitForEnv) {
        copiedSnapshotView = resolvedColorViewForBypass;
      } else {
        if (fullscreenStages) {
          ensurePostProcessSnapshotTexture(
            context,
            (context as unknown as { _device?: GPUDevice | null })._device,
          );
        }
        const _ppCtx = context as unknown as {
          _currentCommandEncoder?: GPUCommandEncoder | null;
          _postProcessSnapshotTexture?: GPUTexture | null;
          _postProcessSnapshotView?: GPUTextureView | null;
          _postProcessSnapshotWidth?: number;
          _postProcessSnapshotHeight?: number;
        };
        const ppEncoder = _ppCtx._currentCommandEncoder;
        const ppSnapshot = _ppCtx._postProcessSnapshotTexture;
        if (
          fullscreenStages &&
          ppEncoder &&
          ppSnapshot &&
          _ppCtx._postProcessSnapshotView &&
          (_ppCtx._postProcessSnapshotWidth ?? 0) > 0 &&
          (_ppCtx._postProcessSnapshotHeight ?? 0) > 0
        ) {
          // Texture copies cannot be encoded while a render pass is active.
          context.endCurrentRenderPass?.();
          const canvasTex = (
            context as unknown as {
              _context?: { getCurrentTexture: () => GPUTexture };
            }
          )._context?.getCurrentTexture();
          if (canvasTex) {
            try {
              ppEncoder.copyTextureToTexture(
                { texture: canvasTex },
                { texture: ppSnapshot },
                {
                  width: _ppCtx._postProcessSnapshotWidth!,
                  height: _ppCtx._postProcessSnapshotHeight!,
                  depthOrArrayLayers: 1,
                },
              );
              copiedSnapshotView = _ppCtx._postProcessSnapshotView;
            } catch (error: unknown) {
              reportCloudLifecycleError(
                context,
                "Environmental snapshot copy failed.",
                error,
              );
            }
          }
        }
      }

      cloudFrame = createCloudFrameOutcome(
        cloudPlan,
        cloudRenderer,
        cloudPreparation,
        cloudNegativeReason,
        copiedSnapshotView,
        cloudDepthView,
        fullscreenStages,
      );

      // Environmental effects run after post-processing so their canvas writes
      // composite over, rather than get overwritten by, the scene-color blit.
      host._executeEnvironmentalEffects(config, cloudFrame);

      // Fail-safe: if we bypassed IdentityBlit expecting an environmental stage
      // to write the canvas, and all stages culled/skipped, blit scene color now.
      if (bypassIdentityBlitForEnv && !context.canvasColorTouchedThisFrame) {
        host._runPostProcessing(config);
      }
    }
  } finally {
    finishCloudPreviewFrame(context, cloudPlan);
    if (cloudRenderer?.cancelPreparedCloudFrame && cloudPreparation) {
      try {
        cloudRenderer.cancelPreparedCloudFrame(cloudPreparation);
      } catch (error: unknown) {
        reportCloudLifecycleError(
          context,
          "Procedural cloud finalization failed.",
          error,
        );
      }
    }

    // The model renderer publishes transmission demand during scene update.
    // Clear it only after all per-frustum captures have consumed it.
    context._sceneHasTransmission = false;
  }
}
