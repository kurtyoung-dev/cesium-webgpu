/// <reference types="@webgpu/types" />
/**
 * The per-frame entry of `WebGPUSceneRenderer.executeCommands`: viewport
 * snapshot, the pick pass, resource preparation, the frustum loop and the
 * post-frustum chain.
 *
 * @private
 */
import { shouldExecuteWebGPUSceneFrame } from "./WebGPUSceneRendererEnvironmentDemand.js";
import { isDeviceLost } from "./WebGPUDeviceInvalidationBus.js";
import { resetPerFrameState } from "./WebGPUSceneRendererFrameReset.js";
import { executeFrustumLoop } from "./WebGPUSceneRendererFrustumLoop.js";
import { setupSceneFramebufferRenderPass } from "./WebGPUSceneRendererPassRedirect.js";
import { executePostFrustumChain } from "./WebGPUSceneRendererPostFrustumChain.js";
import type { WebGPURenderFrameConfig } from "./WebGPUSceneRendererCommandBatch.js";
import type { WebGPUSceneRenderer } from "./WebGPUSceneRenderer.js";

export function executeSceneCommands(
  host: WebGPUSceneRenderer,
  config: WebGPURenderFrameConfig,
): void {
  const { scene, context, passState, picking } = config;
  // The context declines every encoder, clear and draw while its device is
  // lost, so the whole pass chain below would record into nothing. Decline
  // the frame as a unit instead: one guard is auditable where a hundred
  // downstream null checks are not, and no pass can raise out of a render
  // loop that has to survive to deliver the recovered frame.
  if (isDeviceLost(context._device)) {
    return;
  }
  host._lastContext = context;
  host._lastOITRequested = config.useOIT === true;
  host._webgpuOITActiveThisFrame = false;
  host._gpuCullingRequestedMode =
    (scene as { gpuCullingHint?: "auto" | "always" | "never" })
      .gpuCullingHint ?? "never";

  // Stash the scene for `_resumeScenePass` and
  // `_clearDepthStencil` so they can read `scene._view.gBufferFramebuffer`
  // when MRT mode is on. Cleared in the picking-early-return below
  // and at the natural end of this method.
  host._scene = scene;

  // Snapshot the requested viewport once
  // per frame. `passState.viewport` is the BoundingRectangle the
  // caller (Scene / pick / OIT) requested; falls back to full canvas
  // when undefined. Bound + clamp to canvas so a stale rectangle
  // from a previous resize doesn't blow past the texture extents.
  const vp = (
    passState as unknown as {
      viewport?: { x: number; y: number; width: number; height: number };
    }
  ).viewport;
  // Bound against the LIVE canvas, not the cached resource pair. The cache
  // is republished by `_ensureResources`, which runs later in this same
  // method, so on the first frame after a resize it still holds the
  // previous extent — too large after a shrink, which is precisely the
  // overrun this clamp exists to prevent. `prepareFrame` has already
  // rebuilt the scene framebuffer at the current canvas size by this point.
  const clampCanvas: HTMLCanvasElement | OffscreenCanvas | undefined =
    context._canvas;
  const clampWidth = clampCanvas?.width ?? host._width;
  const clampHeight = clampCanvas?.height ?? host._height;
  if (vp) {
    host._viewportX = Math.max(0, vp.x | 0);
    host._viewportY = Math.max(0, vp.y | 0);
    // The `Math.max(0, ...)` outer clamp
    // prevents negative width/height when a stale split-screen rect
    // has its origin past the just-shrunk canvas. Negative
    // dimensions trip a WebGPU validation error and drop the frame;
    // clamping to 0 produces a degenerate-but-valid pass that
    // writes nothing this frame and recovers next.
    host._viewportWidth = Math.max(
      0,
      Math.min(clampWidth - host._viewportX, vp.width | 0),
    );
    host._viewportHeight = Math.max(
      0,
      Math.min(clampHeight - host._viewportY, vp.height | 0),
    );
  } else {
    host._viewportX = 0;
    host._viewportY = 0;
    host._viewportWidth = clampWidth;
    host._viewportHeight = clampHeight;
  }

  // --- PICK PASS: Render to pick framebuffer ---
  if (picking) {
    host._cpuPassProfiler.beginFrame();
    host._cpuPassProfiler.beginPass("pick");
    try {
      host._executePickPass(config);
    } finally {
      host._cpuPassProfiler.endPass("pick");
      host._cpuPassProfiler.endFrame();
    }
    // Pick frames also call
    // `modelFr.update`, which sets `_sceneHasTransmission` when a
    // transmissive primitive is in view. The pick branch doesn't run
    // the regular capture step and exits before the end-of-frame
    // reset, so the flag would leak into the next regular frame and
    // trigger an unnecessary capture there. Reset here to keep the
    // flag scoped to the frame that set it.
    context._sceneHasTransmission = false;
    // Clear the stashed scene reference on a pick
    // early-return so a regular frame that follows doesn't see a
    // stale scene ref if it somehow skips the executeCommands entry.
    host._scene = null;
    return;
  }

  const view = scene._view;
  const { frustumCommandsList } = view;
  const numFrustums: number = frustumCommandsList.length;

  // One-time diagnostic: confirm executeCommands is reached and show
  // the frustum count + usePostProcess value. If this never appears in
  // the console, the WebGPU scene renderer isn't being invoked at all.
  //>>includeStart('debug', pragmas.debug);
  if (!host._execDebugLogged) {
    host._execDebugLogged = true;
    console.log(
      `[WebGPU:SceneRenderer] executeCommands called — ` +
        `numFrustums=${numFrustums} ` +
        `usePostProcess=${config.usePostProcess} ` +
        `_postProcess=${!!host._postProcess} ` +
        `picking=${config.picking} ` +
        `sceneFramebuffer=${!!host._sceneFramebuffer}`,
    );
  }
  //>>includeEnd('debug');

  // A command-empty view can still contain screen-space environmental
  // content (most importantly a volumetric cloud deck while looking wholly
  // above the globe). Keep the original zero-work fast path only when no
  // environmental consumer is active. Demanded empty frames continue below:
  // the scene framebuffer is cleared, post-process reaches the canvas, and
  // the environmental chain composites over that valid empty scene.
  if (!shouldExecuteWebGPUSceneFrame(numFrustums, scene, context)) {
    return;
  }

  //>>includeStart('debug', pragmas.debug);
  // Temporary debug: log command counts once on first frame
  if (!host._debugLogged) {
    host._debugLogged = true;
    const passNames: Record<number, string> = {
      0: "ENVIRONMENT",
      2: "GLOBE",
      3: "TERRAIN_CLASS",
      8: "OPAQUE",
      9: "TRANSLUCENT",
    };
    for (let f = 0; f < numFrustums; f++) {
      const fc = frustumCommandsList[f];
      const counts: string[] = [];
      for (const [idx, name] of Object.entries(passNames)) {
        const cnt = fc.indices[Number(idx)] ?? 0;
        if (cnt > 0) {
          counts.push(`${name}=${cnt}`);
        }
      }
      if (counts.length > 0) {
        console.log(`[WebGPU] Frustum ${f}: ${counts.join(", ")}`);
      }
    }
  }
  //>>includeEnd('debug');

  // Ensure rendering resources are created/sized
  host._ensureResources(config);

  // Post-init diagnostic: log the ACTUAL resource state after
  // _ensureResources has had a chance to create everything. This is the
  // diagnostic that matters — the earlier one fires before init.
  //>>includeStart('debug', pragmas.debug);
  if (!host._postInitDebugLogged) {
    host._postInitDebugLogged = true;
    const sf = host._sceneFramebuffer;
    const pp = host._postProcess;
    console.log(
      `[WebGPU:SceneRenderer] POST-INIT state — ` +
        `_postProcess=${!!pp} hasActiveStages=${pp?.hasActiveStages} ` +
        `sceneFramebuffer=${!!sf} colorTarget=${!!sf?.colorTarget} ` +
        `depthStencilTexture=${!!sf?.depthStencilTexture} ` +
        `canvasTextureView=${!!context.currentTextureView} ` +
        `encoder=${!!context._currentCommandEncoder} ` +
        `oit=${!!host._oit} globeDepth=${!!host._globeDepth} ` +
        `depthPlane=${!!host._depthPlane}`,
    );
  }
  //>>includeEnd('debug');

  // Performance infrastructure: begin frame for render bundles, indirect draws, profiling
  //
  // In the Scene 2D two-pass wrap, `beginFrame` runs only on the
  // first pass (`sceneFbLoad` false) and `endFrame` only on the last pass
  // (`deferComposite` false), so the begin/end pair stays balanced across
  // the two `executeCommands` calls that render one frame.
  const perfManager = context.performanceManager;
  if (perfManager && !config.sceneFbLoad) {
    perfManager.beginFrame();
  }

  // Dispatch clustered-lighting compute passes once per frame before any
  // material draws. The dispatcher
  // internally checks scene.clusteredLightingEnabled + light count
  // and skips both compute passes when disabled or empty. Output
  // storage buffers + params uniform are bound by consumer
  // pipelines at @group(4) through the chunk in ClusteredLighting.wgsl.
  host._dispatchClusteredLighting(config);

  // Shadow casting is not dispatched here.
  // `SceneRenderer.executeShadowMapCastCommands` is the canonical,
  // backend-neutral site and the only place that populates
  // `ShadowMap.passes[j].commandList` (light-frustum + per-cascade culling of
  // `shadowState.casterCommands`), and it delegates to
  // `context.executeShadowMapCastCommands` immediately afterwards, before
  // `executeCommands` is ever reached.
  //
  // `WebGPUContext.executeShadowMapCastCommands` empties the per-pass command
  // lists when it finishes. Dispatching again here would collect no casters,
  // take the caster-less transition-clear branch, and wipe the depth written
  // by the canonical dispatch on the same command encoder before the color
  // pass samples it. Every receiver would then read an all-far depth map and
  // report fully lit.
  //
  // The `shadow` CPU-pass-profiler bucket goes with it: the dispatch no longer
  // happens inside the renderer's frame. `shouldClearShadowCastTarget` also
  // prevents a caster-less re-entry from wiping same-frame content.

  // Bias the opaque near plane to avoid cracks between adjacent frustums.
  const opaqueFrustumNearOffset: number =
    scene.opaqueFrustumNearOffset ?? 0.9999;

  // Redirect rendering from the canvas to the scene framebuffer.
  setupSceneFramebufferRenderPass(host, context, config);

  // Reset per-frame state before entering the frustum loop.
  resetPerFrameState(host, context);

  // The multi-frustum helper also owns 2D jitter because the jitter feeds
  // only that loop.
  host._beginDepthPlanePass(config, numFrustums);
  executeFrustumLoop(host, config, opaqueFrustumNearOffset);

  // The post-frustum chain owns overlays, the depth plane, environmental
  // effects, the invert composite, velocity, post-process, and teardown.
  //
  // On the first half of the Scene 2D wrap (`deferComposite`), skip
  // the chain entirely: the half just accumulates its draws into the scene
  // framebuffer. The pass it left open is closed + reopened with
  // loadOp="load" by the second half's `setupSceneFramebufferRenderPass`,
  // and the second half runs the chain once over the fully-accumulated FB.
  if (!config.deferComposite) {
    host._cpuPassProfiler.beginPass("postFrustumChain");
    try {
      executePostFrustumChain(host, context, config, frustumCommandsList);
    } finally {
      host._cpuPassProfiler.endPass("postFrustumChain");
    }
  }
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
