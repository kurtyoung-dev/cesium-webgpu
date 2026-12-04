/// <reference types="@webgpu/types" />
/**
 * The G-buffer producer, the invert-classification composite, the refraction
 * capture, clustered lighting and the velocity pass of `WebGPUSceneRenderer`.
 *
 * @private
 */
import {
  dispatchGBufferNormalsFromDepth,
  type GBufferComputeHost,
} from "./WebGPUGBufferRenderer.js";
import {
  isInvertClassificationReady,
  executeInvertClassificationComposite,
} from "./WebGPUInvertClassification.js";
import {
  _getWarnedCommands,
  type WebGPURenderFrameConfig,
} from "./WebGPUSceneRendererCommandBatch.js";
import { isSceneFBMrtMode } from "./WebGPUSceneFBTargetHelpers.js";
import type { WebGPUSceneRenderer } from "./WebGPUSceneRenderer.js";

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
export function executeSceneGBufferProducer(
  host: WebGPUSceneRenderer,
  config: WebGPURenderFrameConfig,
): void {
  const frameState = config.scene.frameState as
    { useDeferredLighting?: boolean } | undefined;
  if (!frameState || frameState.useDeferredLighting !== true) {
    return;
  }
  // Skip the compute producer in multiple-render-target mode. Converted
  // primitives' `@location(1)` outputs are the source
  // of truth; non-emitting primitives leave the loadOp=clear
  // sentinel (0,0,0,1) and consumers fall back to depth-derived for
  // those pixels via the existing length(xyz) < 0.01 check.
  if (isSceneFBMrtMode()) {
    return;
  }
  const context = config.context as unknown as {
    _currentCommandEncoder: GPUCommandEncoder | null;
    device: GPUDevice | null;
    drawingBufferWidth: number;
    drawingBufferHeight: number;
    uniformState?: { inverseProjection?: ArrayLike<number> };
    endCurrentRenderPass?: () => void;
    resumeDefaultRenderPass?: () => void;
  };
  // Close any render pass still open on the shared command encoder before
  // starting a
  // compute pass. WebGPU forbids `beginComputePass` while a render
  // pass is recording on the same encoder. The post-frustum chain
  // calls us right after `_executeEnvironmentalEffects`, which may
  // leave the scene render pass open if it didn't enter
  // post-process mode yet.
  context.endCurrentRenderPass?.();
  const encoder = context._currentCommandEncoder;
  const device = context.device;
  // Read the depth attachment the scene pass wrote, through its depth-only
  // aspect view at the attachment's own sample count; the dispatcher picks
  // the `texture_depth_2d` or `texture_depth_multisampled_2d` pipeline from
  // that count. The framebuffer's `depthSampleableView` is not used: under
  // MSAA it is the single-sample `r16float` conversion, which neither
  // pipeline binds. `context.depthOnlyTextureView` belongs to a separate
  // attachment; binding it here produces zero-depth samples, degenerate
  // unprojected positions, and an all-sentinel G-buffer.
  const depthTarget = host._sceneFramebuffer?.colorTarget ?? null;
  const depthView = depthTarget?.getDepthAspectView() ?? null;
  if (!encoder || !device || !depthTarget || !depthView) {
    // Surface a missing command encoder, device, or sampleable scene-depth
    // view instead of silently omitting the G-buffer producer.
    if (!host._gbufferProducerWarnedNoDepth) {
      host._gbufferProducerWarnedNoDepth = true;
      //>>includeStart('debug', pragmas.debug);
      console.warn(
        "[Phase8a] G-buffer producer skipped: no command encoder, device or " +
          "sampleable scene depth.",
      );
      //>>includeEnd('debug');
    }
    return;
  }

  const scene = config.scene as unknown as {
    _view?: {
      gBufferFramebuffer?: {
        framebuffer?: unknown;
        normalRoughnessTexture: GPUTextureView | null;
      };
    };
  };
  const gBuffer = scene._view?.gBufferFramebuffer;
  const outputView = gBuffer?.normalRoughnessTexture ?? null;
  if (!outputView) {
    return;
  }

  const invProj = context.uniformState?.inverseProjection;
  if (!invProj) {
    return;
  }

  const w = context.drawingBufferWidth || 1;
  const h = context.drawingBufferHeight || 1;
  const invProjArr =
    invProj instanceof Float32Array ? invProj : new Float32Array(invProj);

  // The dispatcher host is the `WebGPUPerformanceManager`, not the
  // SceneRenderer — the PerfMgr owns the compute pipeline cache, the
  // `dispatchCompute` method, and the `_context.supportsComputeShaders`
  // capability flag. The cache slot for G-buffer resources also lives
  // on the PerfMgr (parallel to `_atmosphereLutResources`).
  const ctxWithPerfMgr = config.context as unknown as {
    performanceManager?: GBufferComputeHost;
  };
  const perfMgr = ctxWithPerfMgr.performanceManager;
  if (!perfMgr) {
    return;
  }

  // The depth attachment's own sample count selects the matching pipeline.
  // `scene.msaaSamples` is the requested rate, not the count: a request of 2
  // builds a 4-sample attachment, and temporal anti-aliasing builds a
  // single-sample one.
  const depthSampleCount = depthTarget.getSampleCount();
  dispatchGBufferNormalsFromDepth(perfMgr, encoder, device, {
    inverseProjection: invProjArr,
    viewportWidth: w,
    viewportHeight: h,
    depthView,
    outputView,
    depthSampleCount,
  });
  // Resume the scene render pass for downstream stages (invert
  // classification composite, velocity pass, post-process). Matches
  // the pattern used by `_executeDebugDepthOverlay` /
  // `executeEnvironmentalEffects`.
  context.resumeDefaultRenderPass?.();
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
export function runSceneInvertClassificationComposite(
  host: WebGPUSceneRenderer,
  config: WebGPURenderFrameConfig,
): void {
  if (!config.useInvertClassification) {
    return;
  }
  const { scene, context } = config;
  const invertOwner = (
    scene as unknown as {
      _invertClassification?: CesiumObjectWithWebGPUCache;
    }
  )._invertClassification;
  if (!invertOwner || !isInvertClassificationReady(invertOwner)) {
    return;
  }

  // Each ground and vector-tile classifier renderer emits a dedicated
  // `IGNORE_SHOW` stencil-write command alongside its color
  // command for 3D-Tile classification. The dispatcher in
  // `WebGPUSceneRenderer3DTilePasses.ts` runs those commands inside the
  // invert FBO and flips `invertHasStencilData = true` once the
  // CLASSIFICATION_IGNORE_SHOW pass ran with > 0 commands, which makes
  // the stencil-gated composite branch in `runInvertCompositeFromTracker`
  // active.

  // End the current scene pass so the composite can run outside a render
  // pass, then resolve multisampled color into the single-sample view on
  // demand. Both the stencil-gated path
  // (writes MSAA + auto-resolves at its own pass end) and the fallback path
  // (writes the resolved view directly) require the resolved view to already
  // hold the accumulated scene color. The ensure is inert without MSAA.
  context.endCurrentRenderPass?.();
  host._ensureSceneColorResolved(context);

  const encoder: GPUCommandEncoder | undefined = context._currentCommandEncoder;
  const colorTarget = host._sceneFramebuffer?.colorTarget;
  const resolveView: GPUTextureView | undefined =
    colorTarget?.getColorTextureView?.(0);

  // When the stencil-ready flag is set, the
  // `CLASSIFICATION_IGNORE_SHOW` pass has written stencil
  // bits into the invert FBO), pass the MSAA scene-color attachment
  // view so the composite can run at MSAA sample count alongside
  // the MSAA invert depth-stencil. Otherwise fall back to the
  // single-sample, single-pass composite.
  //
  // `GPURenderPassColorAttachment.view` is typed `GPUTexture | GPUTextureView`
  // by `@webgpu/types`, but our `WebGPURenderTarget` always stores a
  // `GPUTextureView` in its `RenderTargetAttachment.view` field. Narrow
  // here so the composite call site sees the precise type it requires.
  const rawAttachmentView =
    host._invertClassStencilReady && colorTarget?.getColorAttachments
      ? colorTarget.getColorAttachments()[0]?.view
      : undefined;
  const sceneAttachmentView: GPUTextureView | undefined =
    rawAttachmentView !== undefined && "createView" in rawAttachmentView
      ? rawAttachmentView.createView()
      : (rawAttachmentView as GPUTextureView | undefined);

  if (encoder && resolveView) {
    executeInvertClassificationComposite(
      invertOwner,
      encoder,
      resolveView,
      sceneAttachmentView,
      host._invertClassStencilReady,
    );
  } else {
    //>>includeStart('debug', pragmas.debug);
    console.warn(
      `[WebGPU:SceneRenderer] InvertClassification composite skipped ` +
        `— encoder=${!!encoder} resolveView=${!!resolveView}`,
    );
    //>>includeEnd('debug');
  }

  // Resume default scene pass for any remaining work (post-process
  // starts by ending the pass itself, so the resume here is cheap).
  context.resumeDefaultRenderPass?.();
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
export function captureSceneRefraction(
  host: WebGPUSceneRenderer,
  config: WebGPURenderFrameConfig,
): void {
  const { context } = config;
  if (!context._sceneHasTransmission || !host._sceneFramebuffer) {
    return;
  }
  const device: GPUDevice | undefined = context._device;
  if (!device) {
    return;
  }

  // End the scene pass for the copy, then resolve multisampled color on
  // demand. The refraction source is the resolved color texture returned by
  // `colorTarget.getColorTexture()`. The ensure is inert without MSAA.
  context.endCurrentRenderPass?.();
  host._ensureSceneColorResolved(context);
  const encoder: GPUCommandEncoder | undefined = context._currentCommandEncoder;
  if (!encoder) {
    // Without an encoder we can't issue the copy — resume the scene
    // pass anyway so subsequent work doesn't run into a half-closed
    // pass.
    host._resumeScenePass(context);
    return;
  }

  const captured = host._sceneFramebuffer.captureRefraction(
    device,
    encoder,
    host._width,
    host._height,
  );
  if (captured) {
    context._refractionSceneView = host._sceneFramebuffer.refractionView;
  }
  host._resumeScenePass(context);
}

export function runSceneVelocityPass(
  host: WebGPUSceneRenderer,
  config: WebGPURenderFrameConfig,
): void {
  const { context, scene } = config;
  if (!scene?.taaEnabled || !host._sceneFramebuffer) {
    return;
  }
  const view = scene._view;
  const frustumCommandsList = view?.frustumCommandsList;
  if (!frustumCommandsList || frustumCommandsList.length === 0) {
    return;
  }

  let anyVelocity = false;
  for (let f = 0; f < frustumCommandsList.length && !anyVelocity; f++) {
    const fc = frustumCommandsList[f];
    if (!fc) {
      continue;
    }
    const passes = fc.commands;
    const indices = fc.indices;
    for (let p = 0; p < passes.length && !anyVelocity; p++) {
      const arr = passes[p] as Array<{ velocityCommand?: unknown }>;
      const cnt = indices[p] ?? 0;
      for (let i = 0; i < cnt; i++) {
        if (arr[i]?.velocityCommand) {
          anyVelocity = true;
          break;
        }
      }
    }
  }
  if (!anyVelocity) {
    return;
  }

  const device: GPUDevice | undefined = context._device;
  if (!device) {
    return;
  }
  const width = host._width;
  const height = host._height;
  const velocityView = host._sceneFramebuffer.ensureVelocityTexture(
    device,
    width,
    height,
  );
  const colorTarget = host._sceneFramebuffer.colorTarget;
  const depthView = colorTarget?.getDepthTextureView?.();
  if (!velocityView || !depthView) {
    return;
  }

  context.endCurrentRenderPass?.();
  const encoder: GPUCommandEncoder | undefined = context._currentCommandEncoder;
  if (!encoder) {
    return;
  }

  // Read-only depth + stencil so the same depth-stencil attachment
  // the main scene pass just wrote is reusable here without a copy.
  // The velocity pipeline declares `depthWriteEnabled: false`, so
  // there's nothing to commit on store.
  const passDesc: GPURenderPassDescriptor = {
    label: "TAA Velocity Pass",
    colorAttachments: [
      {
        view: velocityView,
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
        loadOp: "clear",
        storeOp: "store",
      },
    ],
    depthStencilAttachment: {
      view: depthView,
      depthReadOnly: true,
      stencilReadOnly: true,
    },
  };

  const passEncoder = encoder.beginRenderPass(
    context.withRenderPassTimestamps(passDesc, "TAA Velocity Pass"),
  );
  // Use the per-frame viewport rather than the full canvas so the velocity
  // pass writes only into the requested
  // sub-rectangle (matches the main color pass).
  passEncoder.setViewport(
    host._viewportX,
    host._viewportY,
    host._viewportWidth,
    host._viewportHeight,
    0,
    1,
  );
  passEncoder.setScissorRect(
    host._viewportX,
    host._viewportY,
    host._viewportWidth,
    host._viewportHeight,
  );

  context._currentRenderPassEncoder = passEncoder;

  for (let f = 0; f < frustumCommandsList.length; f++) {
    const fc = frustumCommandsList[f];
    if (!fc) {
      continue;
    }
    const passes = fc.commands;
    const indices = fc.indices;
    for (let p = 0; p < passes.length; p++) {
      const arr = passes[p] as Array<{
        velocityCommand?: { execute?: (e: GPURenderPassEncoder) => void };
      }>;
      const cnt = indices[p] ?? 0;
      for (let i = 0; i < cnt; i++) {
        const velocityCmd = arr[i]?.velocityCommand;
        if (velocityCmd?.execute) {
          try {
            velocityCmd.execute(passEncoder);
          } catch (e: unknown) {
            const warned = _getWarnedCommands(context);
            const key = `velocity:${(e as Error).message?.substring(0, 80)}`;
            if (!warned.has(key)) {
              warned.add(key);
              context.log?.(
                "warn",
                `[TAA Velocity] Command failed: ${(e as Error).message}`,
              );
            }
          }
        }
      }
    }
  }

  passEncoder.end();
  context._currentRenderPassEncoder = null;
}
