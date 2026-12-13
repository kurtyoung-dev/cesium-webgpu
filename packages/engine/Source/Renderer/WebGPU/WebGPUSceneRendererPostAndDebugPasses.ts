/// <reference types="@webgpu/types" />
import type { WebGPUContext } from "./WebGPUContext.js";
import { WebGPUDebugDepthOverlay } from "./WebGPUDebugDepthOverlay.js";
import { WebGPUDebugGBufferOverlay } from "./WebGPUDebugGBufferOverlay.js";
import { WebGPUDebugFrustumOverlay } from "./WebGPUDebugFrustumOverlay.js";
import { WebGPUBoundingVolumeDebugPass } from "./WebGPUBoundingVolumeDebugPass.js";
import {
  executeBatch,
  type WebGPURenderFrameConfig,
} from "./WebGPUSceneRendererCommandBatch.js";
import type { WebGPUSceneRenderer } from "./WebGPUSceneRenderer.js";
import {
  applySelectedIdViewToLibraryStages,
  executePostProcessSelectedIdPass,
} from "./WebGPUPostProcessSelectedPass.js";

// --- Post-processing ---

// Public because the post-frustum chain delegates this pass through the renderer.
export function runScenePostProcessing(
  host: WebGPUSceneRenderer,
  config: WebGPURenderFrameConfig,
  overrideSourceView?: GPUTextureView,
  overrideSourceTexture?: GPUTexture | null,
): void {
  const { context, scene } = config;
  const frameState = scene?._frameState;
  const device: GPUDevice | undefined = context._device;
  if (!device) {
    return;
  }

  // Tier 2 debug — depth-as-color override. When the flag is on we
  // skip the entire production post-process chain and replace it with
  // a single fullscreen depth visualization pass. The check happens
  // *before* the early-out so the debug pass works even when
  // post-process is otherwise disabled.
  if (frameState?.debugShowDepthAsColor === true) {
    host._executeDebugDepthOverlay(config);
    return;
  }

  // G-buffer normal visualization replaces the production post-process
  // chain with a fullscreen blit
  // of `view.gBufferFramebuffer.normalRoughnessTexture`. Requires the
  // G-buffer to be populated; the `CesiumDebug.showGBufferNormals()`
  // command forces `scene.deferredLighting = true` to guarantee that.
  if (
    (frameState as { debugShowGBufferNormals?: boolean })
      ?.debugShowGBufferNormals === true
  ) {
    host._executeDebugGBufferOverlay(config);
    return;
  }

  // Tier 2 debug — frustum / command tint override. Same pattern as
  // depth-as-color: replaces the production post-process chain with a
  // single fullscreen tint pass that samples scene color + depth and
  // multiplies by a per-frustum or per-depth-bucket palette. See
  // `WebGPUDebugFrustumOverlay` for the rationale on why this is a
  // post-process instead of a DebugInspector-style per-command shader
  // clone. `debugShowFrustums` takes priority over `debugShowCommands`
  // when both are on, matching the WebGL ordering.
  if (
    frameState?.debugShowFrustums === true ||
    frameState?.debugShowCommands === true
  ) {
    const mode = frameState.debugShowFrustums === true ? 0 : 1;
    host._executeDebugFrustumOverlay(config, mode);
    return;
  }

  if (!host._postProcess || !config.usePostProcess) {
    // This is a CRITICAL error on WebGPU: without the post-process
    // pipeline the scene framebuffer never gets blitted to the visible
    // canvas, resulting in an all-black output. Log as error (not warn)
    // so it's impossible to miss in the console.
    context.log(
      "error",
      `[PostProcess] CRITICAL — post-process pipeline not active! ` +
        `postProcess=${!!host._postProcess} usePostProcess=${config.usePostProcess}. ` +
        `The WebGPU canvas will be BLACK. Ensure FramebufferOrchestrator sets ` +
        `usePostProcess=true for WebGPU (context.isWebGPU must be true).`,
    );
    return;
  }

  // End the current render pass so we can read the scene texture
  context.endCurrentRenderPass?.();

  const encoder: GPUCommandEncoder | undefined = context._currentCommandEncoder;
  const colorTarget = host._sceneFramebuffer?.colorTarget;
  const sourceView: GPUTextureView | undefined =
    overrideSourceView ?? colorTarget?.getColorTextureView?.(0);
  const targetView: GPUTextureView | undefined = context.currentTextureView;

  // Get depth texture view for depth-dependent effects (AO, DoF)
  const depthView: GPUTextureView | undefined = context._depthStencilView;

  if (encoder && sourceView && targetView) {
    // Pass the scene color texture for auto-exposure compute dispatch.
    const sceneColorTexture =
      overrideSourceTexture !== undefined
        ? overrideSourceTexture
        : (colorTarget?.getColorTexture?.(0) ?? null);
    // Forward the velocity texture populated by the model velocity pass.
    // When no command produced velocity, the TAA effect binds its 1×1 zero
    // placeholder and falls back to depth reprojection.
    const motionView = host._sceneFramebuffer?.velocityView ?? null;
    // Bloom intensity fades from 1.0 at ground level to 0.0 above one Earth
    // radius of
    // altitude. Real orbital photography shows essentially zero
    // bloom on the Earth disk; treating bloom as a camera-lens
    // effect (Frostbite GDC 2016 convention) and gating by
    // altitude matches that without disrupting ground-level
    // bloom for cityscape / atmospheric demos. Always called
    // per-frame; the `enableAltitudeGate` flag on `BloomConfig`
    // controls whether the gate actually fires.
    const bloomEffect = (
      host._postProcess as unknown as {
        bloomEffect?: { applyAltitudeGate?: (h: number) => void };
      }
    ).bloomEffect;
    const heightMeters = frameState?.camera?.positionCartographic?.height ?? 0;
    if (bloomEffect?.applyAltitudeGate) {
      bloomEffect.applyAltitudeGate(heightMeters);
    }
    // The auto-exposure altitude gate is paired with bloom. Its inexpensive
    // compute reduction still runs,
    // but its multiplier blends toward neutral 1.0 as the camera rises
    // above the gate range, so the bright atmosphere limb doesn't pull
    // exposure down and darken the visible disk at orbit. Ground-level
    // demos (cityscape, atmospheric photography) keep full eye
    // adaptation. Real-camera fixed-exposure parity for orbit views.
    const autoExposure = (
      host._postProcess as unknown as {
        autoExposure?: { applyAltitudeGate?: (h: number) => void };
      }
    ).autoExposure;
    if (autoExposure?.applyAltitudeGate) {
      autoExposure.applyAltitudeGate(heightMeters);
    }
    // When deferred lighting populated the G-buffer this frame, forward the
    // normal texture view so ambient occlusion and other consumers
    // can read it. Null otherwise → effects fall back to depth-only
    // reconstruction.
    const view = (
      config.scene as unknown as {
        _view?: {
          gBufferFramebuffer?: {
            normalRoughnessTexture: GPUTextureView | null;
          };
        };
      }
    )._view;
    const useDeferred =
      (config.scene.frameState as { useDeferredLighting?: boolean })
        .useDeferredLighting === true;
    const gbufferDemanded =
      (
        config.context as unknown as {
          _attachmentDemand?: { gbufferDemanded?: boolean };
        }
      )?._attachmentDemand?.gbufferDemanded === true;
    const gBufferNormalView =
      useDeferred || gbufferDemanded
        ? (view?.gBufferFramebuffer?.normalRoughnessTexture ?? null)
        : null;
    const selectedIdView = executePostProcessSelectedIdPass(
      host,
      config,
      encoder,
    );
    applySelectedIdViewToLibraryStages(host._postProcess, selectedIdView);
    host._postProcess.execute(
      encoder,
      sourceView,
      targetView,
      depthView,
      sceneColorTexture,
      motionView,
      gBufferNormalView,
    );
    // The post-process pipeline writes the canvas `targetView` through raw
    // `encoder.beginRenderPass` calls that the context
    // cannot observe. Mark the canvas written so no later default-pass
    // open clears the blit and the endFrame present fallback stays off.
    context.markCanvasContentWritten();
  } else {
    context.log(
      "warn",
      `[PostProcess] MISSING: encoder=${!!encoder} sourceView=${!!sourceView} targetView=${!!targetView}`,
    );
  }

  // Do not open an unconditional canvas pass here. Downstream consumers
  // manage their own passes: the snapshot copy ends passes, environmental effects
  // end+resume around themselves, and legacy overlay commands demand-open
  // the canvas pass in `WebGPUContext.executeDrawCommand`.
}

/**
 * Tier 2 debug — runs the standalone {@link WebGPUDebugDepthOverlay}
 * pass instead of the production post-process chain. Lazily constructs
 * the overlay on first invocation so production frames pay zero cost.
 * Reads camera near/far from the scene's uniform state for depth
 * linearization.
 */
export function executeSceneDebugDepthOverlay(
  host: WebGPUSceneRenderer,
  config: WebGPURenderFrameConfig,
): void {
  const { context, scene } = config;
  const device: GPUDevice | undefined = context._device;
  if (!device) {
    return;
  }

  context.endCurrentRenderPass?.();

  const encoder: GPUCommandEncoder | undefined = context._currentCommandEncoder;
  const targetView: GPUTextureView | undefined = context.currentTextureView;
  // Reads the unified single-sample `unfilterable-float` `texture_2d<f32>`
  // depth view (depth-only aspect at 1x, `r32float` resolve under MSAA).
  const depthView: GPUTextureView | undefined =
    host._sceneFramebuffer?.depthSampleableView;

  if (!encoder || !targetView || !depthView) {
    if (!host._depthOverlayWarningLogged) {
      context.log?.(
        "warn",
        "[WebGPU:DepthOverlay] depth-as-color requires a scene framebuffer with sampleable depth; overlay skipped",
      );
      host._depthOverlayWarningLogged = true;
    }
    context.resumeDefaultRenderPass?.();
    return;
  }

  if (!host._debugDepthOverlay) {
    host._debugDepthOverlay = new WebGPUDebugDepthOverlay();
  }
  host._debugDepthOverlay.initialize(
    device,
    context._presentationFormat ?? "bgra8unorm",
  );

  const camera = scene?.camera;
  const frustum = camera?.frustum;
  const near = frustum?.near ?? 1;
  const far = frustum?.far ?? 1e9;
  const fs = scene?._frameState;
  let mode = (fs?.debugDepthAsColorMode as number) | 0 || 0;
  // Windowed band (meters of eye-space distance). When max > min, force the
  // windowed overlay mode (3 = turbo, 4 = grayscale) so a tight depth band
  // gets the full color range — discriminates near-identical depths the
  // log-normalized modes 0-2 collapse to one shade.
  const windowMin = (fs?.debugDepthWindowMin as number) || 0;
  const windowMax = (fs?.debugDepthWindowMax as number) || 0;
  const useTurbo = fs?.debugDepthWindowTurbo !== false;
  if (windowMax > windowMin) {
    mode = useTurbo ? 3 : 4;
  }

  host._debugDepthOverlay.execute(
    encoder,
    depthView,
    targetView,
    near,
    far,
    mode,
    windowMin,
    windowMax,
    useTurbo,
  );
  // The overlay wrote the canvas through its own pass. Mark it written so
  // the resume below cannot clear the output on its first context-managed open.
  context.markCanvasContentWritten();

  context.resumeDefaultRenderPass?.();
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
export function executeSceneDebugGBufferOverlay(
  host: WebGPUSceneRenderer,
  config: WebGPURenderFrameConfig,
): void {
  const { context, scene } = config;
  const device: GPUDevice | undefined = context._device;
  if (!device) {
    return;
  }

  context.endCurrentRenderPass?.();

  const encoder: GPUCommandEncoder | undefined = context._currentCommandEncoder;
  const targetView: GPUTextureView | undefined = context.currentTextureView;
  const view = (
    scene as unknown as {
      _view?: {
        gBufferFramebuffer?: {
          normalRoughnessTexture: GPUTextureView | null;
        };
      };
    }
  )._view;
  const gBufferView = view?.gBufferFramebuffer?.normalRoughnessTexture ?? null;

  if (!encoder || !targetView || !gBufferView) {
    // Without a G-buffer the overlay can't run. Clear to magenta so
    // the user knows "you turned the toggle on but the producer
    // didn't populate the target this frame — likely
    // scene.deferredLighting needs to be true too."
    if (encoder && targetView) {
      const passEncoder = encoder.beginRenderPass(
        context.withRenderPassTimestamps({
          label: "DebugGBufferOverlay clear (no g-buffer)",
          colorAttachments: [
            {
              view: targetView,
              loadOp: "clear",
              storeOp: "store",
              clearValue: { r: 0.5, g: 0, b: 0.5, a: 1 },
            },
          ],
        }),
      );
      passEncoder.end();
      // Record the sentinel clear so a later pass does not clear it again.
      context.markCanvasContentWritten();
    }
    context.resumeDefaultRenderPass?.();
    return;
  }

  if (!host._debugGBufferOverlay) {
    host._debugGBufferOverlay = new WebGPUDebugGBufferOverlay();
  }
  host._debugGBufferOverlay.initialize(
    device,
    context._presentationFormat ?? "bgra8unorm",
  );

  host._debugGBufferOverlay.execute(encoder, gBufferView, targetView);
  // Record that the overlay wrote the canvas through its own pass.
  context.markCanvasContentWritten();

  context.resumeDefaultRenderPass?.();
}

/**
 * Tier 2 debug — runs the {@link WebGPUDebugFrustumOverlay} in place of
 * the production post-process chain. Samples the scene framebuffer's
 * color + sampleable depth view (`unfilterable-float` `texture_2d<f32>` in
 * both single-sample and MSAA modes), tints per pixel by frustum membership
 * (mode 0) or depth-banded palette (mode 1), and blits to the canvas.
 */
export function executeSceneDebugFrustumOverlay(
  host: WebGPUSceneRenderer,
  config: WebGPURenderFrameConfig,
  mode: number,
): void {
  const { context, scene } = config;
  const device: GPUDevice | undefined = context._device;
  if (!device) {
    return;
  }

  context.endCurrentRenderPass?.();

  const encoder: GPUCommandEncoder | undefined = context._currentCommandEncoder;
  const targetView: GPUTextureView | undefined = context.currentTextureView;
  const colorTarget = host._sceneFramebuffer?.colorTarget;
  const sceneColorView: GPUTextureView | undefined =
    colorTarget?.getColorTextureView?.(0);
  const sceneDepthView: GPUTextureView | undefined =
    host._sceneFramebuffer?.depthSampleableView;

  if (!encoder || !targetView || !sceneColorView || !sceneDepthView) {
    if (!host._depthOverlayWarningLogged) {
      context.log?.(
        "warn",
        "[WebGPU:FrustumOverlay] requires a scene framebuffer with " +
          "depthSampleableView; overlay skipped",
      );
      host._depthOverlayWarningLogged = true;
    }
    context.resumeDefaultRenderPass?.();
    return;
  }

  if (!host._debugFrustumOverlay) {
    host._debugFrustumOverlay = new WebGPUDebugFrustumOverlay();
  }
  host._debugFrustumOverlay.initialize(
    device,
    context._presentationFormat ?? "bgra8unorm",
  );

  const camera = scene?.camera;
  const frustum = camera?.frustum;
  const globalNear = frustum?.near ?? 1;
  const globalFar = frustum?.far ?? 1e9;

  // Captured during the multi-frustum loop. Fall back to the camera
  // near/far as a single range if the loop didn't populate anything —
  // happens when `numFrustums === 0` (no drawn commands this frame).
  const ranges =
    host._capturedFrustumRanges.length > 0
      ? host._capturedFrustumRanges
      : [{ near: globalNear, far: globalFar }];

  host._debugFrustumOverlay.execute(
    encoder,
    sceneColorView,
    sceneDepthView,
    targetView,
    globalNear,
    globalFar,
    mode,
    ranges,
  );
  // Record that the overlay wrote the canvas through its own pass.
  context.markCanvasContentWritten();

  context.resumeDefaultRenderPass?.();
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
export function executeSceneBoundingVolumeDebugPass(
  host: WebGPUSceneRenderer,
  config: WebGPURenderFrameConfig,
): void {
  const { context, scene } = config;
  const device: GPUDevice | undefined = context._device;
  const frameState = scene?._frameState;
  if (!device || !frameState) {
    return;
  }

  // Collect flagged commands. Default-off: an empty list means no pass.
  const commandList = frameState.commandList as
    | Array<{
        debugShowBoundingVolume?: boolean;
        boundingVolume?: unknown;
      }>
    | undefined;
  if (!commandList || commandList.length === 0) {
    return;
  }
  const items = [];
  for (let i = 0; i < commandList.length; i++) {
    const cmd = commandList[i];
    if (cmd.debugShowBoundingVolume !== true || !cmd.boundingVolume) {
      continue;
    }
    const item = WebGPUBoundingVolumeDebugPass.makeItem(cmd.boundingVolume);
    if (item) {
      items.push(item);
    }
  }
  if (items.length === 0) {
    return;
  }

  const colorTarget = host._sceneFramebuffer?.colorTarget;
  const targetView: GPUTextureView | undefined =
    colorTarget?.getColorTextureView?.(0);
  if (!targetView) {
    return;
  }

  // The wireframe draws into the resolved color view, so first ensure that it
  // contains accumulated scene color. This is reached only for a flagged
  // command and is inert without MSAA, leaving ordinary frames unchanged.
  host._ensureSceneColorResolved(context);

  // Close the scene pass so we can open our own single-attachment pass on
  // the resolved color view.
  context.endCurrentRenderPass?.();
  const encoder: GPUCommandEncoder | undefined = context._currentCommandEncoder;
  if (!encoder) {
    return;
  }

  if (!host._boundingVolumeDebugPass) {
    host._boundingVolumeDebugPass = new WebGPUBoundingVolumeDebugPass();
  }
  host._boundingVolumeDebugPass.initialize(
    device,
    context.scenePipelineFormat ?? context._presentationFormat ?? "bgra8unorm",
  );

  const uniformState = context.uniformState as unknown as {
    view: import("@cesium/core").Matrix4;
    projection: import("@cesium/core").Matrix4;
    cameraPosition: { x: number; y: number; z: number };
  };
  host._boundingVolumeDebugPass.execute(
    encoder,
    targetView,
    items,
    uniformState,
  );
}

// --- Pass helper ---

// Public because the frustum loop delegates this pass through the renderer.
export function executeScenePassCommands(
  host: WebGPUSceneRenderer,
  frustumCommands: CesiumFrustumCommands,
  passIndex: number,
  scene: CesiumScene,
  context: WebGPUContext,
  passState: CesiumPassState,
): void {
  const commands = frustumCommands.commands[passIndex];
  const count: number = frustumCommands.indices[passIndex];
  if (count === 0) {
    return;
  }
  context.uniformState?.updatePass(passIndex);
  executeBatch(commands, count, scene, context, passState);
}
