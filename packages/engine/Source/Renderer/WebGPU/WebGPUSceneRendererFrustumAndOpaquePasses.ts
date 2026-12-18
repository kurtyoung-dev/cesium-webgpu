/// <reference types="@webgpu/types" />
import Pass from "../../Renderer/Pass.js";
import type { WebGPUContext } from "./WebGPUContext.js";
import type { WebGPUDepthPlanePassKind } from "./WebGPUDepthPlane.js";
import { applyProjectionJitterToScratch } from "./WebGPUTAAEffect.js";
import {
  executeEnvironmentalEffects,
  type EnvironmentalCloudFrameOutcome,
} from "./WebGPUSceneRendererEnvironmentalEffects.js";
import { executeGlobeDispatch } from "./WebGPUSceneRendererGlobePass.js";
import { executeTranslucentPass } from "./WebGPUSceneRendererTranslucentPass.js";
import { execute3DTilePasses } from "./WebGPUSceneRenderer3DTilePasses.js";
import { buildMrtSlot1Attachment } from "./WebGPUSceneRendererPassRedirect.js";
import {
  executeBatch,
  type WebGPURenderFrameConfig,
} from "./WebGPUSceneRendererCommandBatch.js";
import { WebGPUSceneRenderer } from "./WebGPUSceneRenderer.js";

// --- Frustum state ---

// Public underscore shared with the pick-pass module and the in-file callers.
export function updateSceneFrustumUniforms(
  host: WebGPUSceneRenderer,
  uniformState: CesiumUniformState,
  near: number,
  far: number,
  scene: CesiumScene,
): void {
  // Create a working frustum from the camera and update uniform state
  // This mirrors the WebGL path which creates a clone and sets near/far on it
  const camera = scene._frameState.camera;
  const cameraFrustum = camera.frustum;
  type CloneableFrustum = typeof cameraFrustum & {
    clone?: (result?: object) => CloneableFrustum;
    _near?: number;
    _far?: number;
    getProjectionMatrix?: (
      convention: WebGPUContext["clipSpaceConvention"],
    ) => CesiumMatrix4;
    getInfiniteProjectionMatrix?: (
      convention: WebGPUContext["clipSpaceConvention"],
    ) => CesiumMatrix4;
  };
  const sourceFrustum = cameraFrustum as CloneableFrustum;
  if (sourceFrustum && sourceFrustum.near !== undefined) {
    // Every built-in Cesium frustum implements clone(result). Reusing one
    // same-prototype clone keeps the per-frustum hot path allocation-free
    // while isolating near/far and projection-cache mutations from Camera.
    const existingScratch = host._frustumScratch as CloneableFrustum | null;
    const compatibleScratch =
      existingScratch !== null &&
      Object.getPrototypeOf(existingScratch) ===
        Object.getPrototypeOf(sourceFrustum)
        ? existingScratch
        : undefined;
    const frustum =
      typeof sourceFrustum.clone === "function"
        ? sourceFrustum.clone(compatibleScratch)
        : sourceFrustum;
    const usingScratch = frustum !== sourceFrustum;
    if (usingScratch) {
      host._frustumScratch = frustum;
    }
    const origNear = sourceFrustum.near;
    const origFar = sourceFrustum.far;
    frustum.near = near;
    frustum.far = far;
    // Force a near/far cache miss for this frustum band. The projection
    // query below and UniformState both receive the context convention
    // explicitly, so construction order cannot change clip-z semantics.
    frustum._near = NaN;
    frustum._far = NaN;

    // Apply the raster-space NDC jitter to the cloned frustum only.
    // UniformState clones both projections before the `finally` block
    // restores their exact cached values. The homogeneous-row translation
    // works for perspective and orthographic matrices and includes the
    // WebGPU framebuffer-Y conversion used by the resolve shader.
    const taaScene = scene as unknown as {
      taaEnabled?: boolean;
      _snapshotMode?: { isFrozen?: boolean };
      _alternateSceneRenderer?: {
        _postProcess?: {
          taaEffect?: {
            projectionJitterNdcX: number;
            projectionJitterNdcY: number;
          };
        };
      };
    };
    const taaEffect = taaScene._alternateSceneRenderer?._postProcess?.taaEffect;
    const jitterActive =
      taaScene.taaEnabled === true &&
      taaEffect !== undefined &&
      scene._frameState?.passes?.render === true &&
      taaScene._snapshotMode?.isFrozen !== true;
    let projection: CesiumMatrix4 | undefined;
    let infiniteProjection: CesiumMatrix4 | undefined;
    try {
      if (jitterActive) {
        const context = scene._frameState.context as unknown as WebGPUContext;
        projection = frustum.getProjectionMatrix?.(context.clipSpaceConvention);
        if (projection === undefined) {
          throw new Error(
            "WebGPU frustum must support explicit clip-space projection",
          );
        }

        const projectionRestore =
          host._projectionJitterRestore ?? new Float64Array(16);
        host._projectionJitterRestore = projectionRestore;
        for (let i = 0; i < 16; i++) {
          projectionRestore[i] = projection[i];
        }
        applyProjectionJitterToScratch(
          projection,
          taaEffect.projectionJitterNdcX,
          taaEffect.projectionJitterNdcY,
        );

        if (typeof frustum.getInfiniteProjectionMatrix === "function") {
          infiniteProjection = frustum.getInfiniteProjectionMatrix(
            context.clipSpaceConvention,
          );
          const infiniteRestore =
            host._infiniteProjectionJitterRestore ?? new Float64Array(16);
          host._infiniteProjectionJitterRestore = infiniteRestore;
          for (let i = 0; i < 16; i++) {
            infiniteRestore[i] = infiniteProjection[i];
          }
          applyProjectionJitterToScratch(
            infiniteProjection,
            taaEffect.projectionJitterNdcX,
            taaEffect.projectionJitterNdcY,
          );
        }
      }

      uniformState.updateFrustum(frustum);
    } finally {
      if (projection !== undefined && host._projectionJitterRestore) {
        for (let i = 0; i < 16; i++) {
          projection[i] = host._projectionJitterRestore[i];
        }
      }
      if (
        infiniteProjection !== undefined &&
        host._infiniteProjectionJitterRestore
      ) {
        for (let i = 0; i < 16; i++) {
          infiniteProjection[i] = host._infiniteProjectionJitterRestore[i];
        }
      }
      // Custom frustum implementations may not provide clone(). Retain the
      // historical fallback but restore their public near/far in all cases.
      if (!usingScratch) {
        sourceFrustum.near = origNear;
        sourceFrustum.far = origFar;
      }
    }
  }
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
export function resumeSceneRendererPass(
  host: WebGPUSceneRenderer,
  context: WebGPUContext,
): void {
  const colorTarget = host._sceneFramebuffer?.colorTarget;
  if (!colorTarget || !context._currentCommandEncoder) {
    // No scene FB yet, or no encoder — fall back to the canvas pass.
    context.resumeDefaultRenderPass?.();
    return;
  }
  // Open the resumed scene segment without an eager color resolve
  // (`resolve:false`); scene color resolves on demand via
  // `_ensureSceneColorResolved`. With no resolveTarget upstream the spread
  // below copies none through (I1), so no map-time deletion is needed.
  const rawColor: GPURenderPassColorAttachment[] | undefined =
    colorTarget.getColorAttachments?.(undefined, {
      resolve: context._sceneColorResolveElisionEnabled !== true,
    });
  let colorAttachments = rawColor?.map((a) => ({
    ...a,
    loadOp: "load" as GPULoadOp,
  }));
  const rawDepth = colorTarget.getDepthStencilAttachment?.();
  const depthStencilAttachment = rawDepth
    ? ({
        ...rawDepth,
        depthLoadOp: "load" as GPULoadOp,
        stencilLoadOp: "load" as GPULoadOp,
      } as GPURenderPassDepthStencilAttachment)
    : undefined;
  if (!colorAttachments?.length) {
    context.resumeDefaultRenderPass?.();
    return;
  }
  // Append the MRT slot-1 G-buffer attachment when
  // MRT mode is on. loadOp="load" preserves writes accumulated in the
  // pass that was just ended.
  const slot1 = buildMrtSlot1Attachment(host._scene, "load");
  if (slot1) {
    colorAttachments = [...colorAttachments, slot1];
  }
  // End through the context helper so the tracked pass target is
  // nulled alongside the encoder (a raw inline end would leave it stale).
  context.endCurrentRenderPass?.();
  const passDesc: GPURenderPassDescriptor = {
    label: "Scene Framebuffer Render Pass",
    colorAttachments,
    depthStencilAttachment,
  };
  const passEncoder = context.beginRenderPass(passDesc, "scene-framebuffer");
  if (!passEncoder) {
    return;
  }
  // Use the per-frame cached viewport so
  // split-screen and sub-viewport callers see their requested
  // rectangle. Falls through to full canvas via the snapshot in
  // `executeCommands`.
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
 * tracked pass state (`_activePassTarget` / canvas-demand bookkeeping). It
 * still takes timestamp writes from the context, so per-pass GPU timing
 * reports the MSAA resolve under the descriptor's label.
 *
 * A resolve that a later scene segment can follow keeps the multisampled
 * color (`storeOp:"store"`), because that segment resumes with
 * `loadOp:"load"`. The post-frustum chain's resolve is the last one of the
 * frame: nothing loads the multisampled color again before the next frame's
 * first segment clears it, so it passes `finalResolve` and the samples are
 * discarded after the resolve instead of being written back.
 *
 * @param context - The active WebGPU context.
 * @param finalResolve - Whether no scene segment follows this resolve in
 *   the frame.
 */
export function ensureSceneRendererColorResolved(
  host: WebGPUSceneRenderer,
  context: WebGPUContext,
  finalResolve = false,
): void {
  if (context._sceneColorResolveElisionEnabled !== true) {
    // Kill switch off — the open sites baked eager resolveTargets, so the
    // resolve view is already current; the demand pass is inert.
    return;
  }
  if ((context._msaaSamples ?? 1) <= 1) {
    return;
  }
  if (context._sceneColorResolvePending !== true) {
    return;
  }
  const colorTarget = host._sceneFramebuffer?.colorTarget;
  const desc = colorTarget?.createColorResolvePassDescriptor?.(
    finalResolve ? "discard" : "store",
  );
  if (!desc) {
    // No resolve target (single-sample) or non-single-color target —
    // leave the flag set (conservative) and skip.
    return;
  }
  // Consumers already end their pass before reading; keep the call
  // idempotent so a stray active pass can't leak into the resolve.
  context.endCurrentRenderPass?.();
  const encoder: GPUCommandEncoder | undefined = context._currentCommandEncoder;
  if (!encoder) {
    // No encoder (e.g. truncated frame) — leave dirty so a later
    // consumer with a valid encoder resolves.
    return;
  }
  const pass = encoder.beginRenderPass(context.withRenderPassTimestamps(desc));
  pass.end();
  context._sceneColorResolvePending = false;
  const actual = context._attachmentDemandActual;
  if (actual) {
    actual.sceneColorResolveOpens += 1;
  }
}

// Public underscore shared with the frustum-loop helper.
export function clearSceneDepthStencil(
  host: WebGPUSceneRenderer,
  context: WebGPUContext,
): void {
  // ── Multi-frustum depth clear — CRITICAL for correct rendering ──
  //
  // Cesium splits the scene into multiple depth-range frustums to preserve
  // depth precision across ~10^7 meters of view distance. Between frustums
  // WebGL calls `gl.clear(DEPTH_BUFFER_BIT)` — depth is wiped while color
  // accumulates. This MUST happen or frustum N's depth values will
  // stomp the depth test in frustum N+1, producing black wedges across
  // the globe where far-frustum tiles occlude near-frustum tiles through
  // a corrupted depth buffer.
  //
  // WebGPU forbids mid-pass clears, so we end the active scene-framebuffer
  // pass and open a new one with `colorLoadOp: "load"` (preserve accumulated
  // color) + `depthLoadOp: "clear"` (reset depth). `getDepthStencilAttachment`
  // already defaults to depthLoadOp="clear", so we only override color.
  //
  // Decide from scene-framebuffer availability rather than the active pass
  // label. Per-frustum globe-depth copies, tile-depth updates, and translucent
  // depth capture can resume under the generic scene-pass label. A label gate
  // would then route the clear and subsequent draws to the canvas, leave the
  // scene framebuffer empty, and produce a black post-process blit.
  const colorTarget = host._sceneFramebuffer?.colorTarget;
  if (colorTarget && context._currentCommandEncoder) {
    // A depth-clear re-open preserves accumulated color (`loadOp:"load"`)
    // but must not eagerly resolve it; scene color resolves
    // on demand (`resolve:false`).
    const rawColor: GPURenderPassColorAttachment[] | undefined =
      colorTarget.getColorAttachments?.(undefined, {
        resolve: context._sceneColorResolveElisionEnabled !== true,
      });
    let colorAttachments = rawColor?.map((a) => ({
      ...a,
      loadOp: "load" as GPULoadOp,
    }));
    const depthStencilAttachment = colorTarget.getDepthStencilAttachment?.();

    if (colorAttachments?.length) {
      // Append the MRT slot-1 G-buffer attachment
      // (loadOp="load" preserves accumulated writes from the prior
      // frustum's globe pass).
      const slot1 = buildMrtSlot1Attachment(host._scene, "load");
      if (slot1) {
        colorAttachments = [...colorAttachments, slot1];
      }
      context.endCurrentRenderPass?.();
      const passDesc: GPURenderPassDescriptor = {
        label: "Scene Framebuffer Render Pass",
        colorAttachments,
        depthStencilAttachment,
      };
      const passEncoder = context.beginRenderPass(
        passDesc,
        "scene-framebuffer",
      );
      if (!passEncoder) {
        return;
      }
      // Use the per-frame viewport.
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
      return;
    }
  }

  // Fallback for non-scene-FB passes (canvas direct, pick buffer, etc.)
  context.clear?.({
    depth: context._clearDepth ?? 1.0,
    stencil: 0,
    color: false,
  });
}

// Globe pass with GlobeDepth integration.

// Public underscore shared with the frustum-loop helper.
export function executeSceneGlobePass(
  host: WebGPUSceneRenderer,
  frustumCommands: CesiumFrustumCommands,
  config: WebGPURenderFrameConfig,
): void {
  const { context } = config;
  const commands = frustumCommands.commands[Pass.GLOBE];
  const count: number = frustumCommands.indices[Pass.GLOBE];
  if (count === 0) {
    return;
  }

  // One-time GPU validation error scope on first globe pass
  const device: GPUDevice | undefined = context._device;
  if (device && !host._globeValidationDone) {
    host._globeValidationDone = true;
    device.pushErrorScope("validation");
    // Pop after frame to check for silent errors
    Promise.resolve().then(() => {
      device.popErrorScope().then((error: GPUError | null) => {
        if (error) {
          console.error(
            `[WebGPU:GlobePass] GPU VALIDATION ERROR: ${error.message}`,
          );
        } else {
          //>>includeStart('debug', pragmas.debug);
          console.log("[WebGPU:GlobePass] No GPU validation errors");
          //>>includeEnd('debug');
        }
      });
    });
  }

  context.uniformState?.updatePass(Pass.GLOBE);

  //>>includeStart('debug', pragmas.debug);
  // Diagnostic: is the render pass pointing at the scene framebuffer?
  if (!host._globePassRPLogged) {
    host._globePassRPLogged = true;
    const rp = context.currentRenderPassEncoder;
    console.log(
      `[WebGPU:GlobePass] RENDER PASS CHECK — ` +
        `hasRenderPass=${!!rp} label="${rp?.label ?? "none"}" ` +
        `count=${count}`,
    );
  }

  // Diagnostic: log globe command count periodically
  if (
    !host._globeCountLogged ||
    host._globeCountLogFrame !== context._frameCount
  ) {
    // Throttle GlobePass log to once per 3 seconds
    const _now = performance.now();
    if (!host._globePassLastLog || _now - host._globePassLastLog > 3000) {
      host._globePassLastLog = _now;
      const hasPass = !!context.currentRenderPassEncoder;
      console.log(
        `[WebGPU:GlobePass] ${count} globe commands, ` +
          `renderPass=${hasPass}, frustumIdx=${host._currentFrustumIndex ?? "?"}`,
      );
    }
  }
  //>>includeEnd('debug');

  // Keep the diagnostic prelude here because its fields are stripped from
  // production builds. Updating the globe uniform pass at the end of the
  // prelude is required before the delegated dispatch begins.
  executeGlobeDispatch(commands, count, config);
}

// --- 3D Tiles passes ---

// Public because the frustum loop delegates this pass through the renderer.
export function executeScene3DTilePasses(
  host: WebGPUSceneRenderer,
  frustumCommands: CesiumFrustumCommands,
  config: WebGPURenderFrameConfig,
  onAfterTileMainPass?: () => void,
): void {
  // Preserve the renderer entry point while delegating the pass implementation.
  execute3DTilePasses(host, frustumCommands, config, onAfterTileMainPass);
}

// --- Opaque pass ---

// Public because the frustum loop delegates this pass through the renderer.
export function executeSceneOpaquePass(
  host: WebGPUSceneRenderer,
  frustumCommands: CesiumFrustumCommands,
  config: WebGPURenderFrameConfig,
): void {
  const { scene, context, passState } = config;
  // Update this every frame so shadow-cascade diagnostics use the current
  // context rather than a context retained from an earlier frame.
  host._lastContext = context as WebGPUContext;
  const commands = frustumCommands.commands[Pass.OPAQUE];
  const count: number = frustumCommands.indices[Pass.OPAQUE];

  // Run frame-start bookkeeping at the top of every opaque pass, even when
  // the GPU cull gate is closed. This serves two purposes:
  //   1. Reset stats accumulators when frustum 0 starts a new
  //      frame, regardless of whether the GPU cull gate fires
  //      (the prior `_statsTickFrameIfNeeded` only ticked on
  //      successful filter calls — frustums where the gate was
  //      off skipped the reset and stats grew forever).
  //   2. Detect frustum-count changes (typical when the user
  //      toggles log-depth) and clear stale per-frustum gate
  //      Maps. Without this the Maps grow over a session and
  //      the cleared-frustum slots hold stale gate states.
  if (!config.picking && host._currentFrustumIndex === 0) {
    host._gpuCullLastInput = 0;
    host._gpuCullLastFiltered = 0;
    host._hiZLastInput = 0;
    host._hiZLastFiltered = 0;
    host._hiZConsumedThisFrame = false;
    host._gpuCullLastTranslucentInput = 0;
    host._gpuCullLastTranslucentFiltered = 0;
    host._sortConsumeAppliedThisFrame = false;
    host._statsLastFrameId++;

    const numFrustums =
      (scene as { _view?: { frustumCommandsList?: { length?: number } } })
        ?._view?.frustumCommandsList?.length ?? 0;
    const trimMap = (m: Map<number, unknown>): void => {
      for (const k of m.keys()) {
        if (k >= numFrustums) {
          m.delete(k);
        }
      }
    };
    trimMap(host._gpuCullActiveByFrustum);
    trimMap(host._gpuCullTranslucentActiveByFrustum);
    trimMap(host._hiZActiveByFrustum);
    trimMap(host._gpuSortActiveByFrustum);
    trimMap(host._lastCullResultsByFrustum);
  }

  if (count === 0) {
    return;
  }
  context.uniformState?.updatePass(Pass.OPAQUE);

  // Threshold-gated GPU culling is reserved for very large opaque batches.
  // CPU culling already runs upstream in `Scene.updateFrameState`,
  // but at the 10K-instance scale the GPU-side fine-grained re-test
  // (frustum from gpuCuller, occlusion from HiZ) still cuts draw-
  // call dispatch. The 1-frame readback latency is acceptable at
  // high densities — visibility doesn't flip frame-to-frame fast
  // enough for popping to be visible. Below the gpuCuller threshold
  // (count < 256) every helper returns the input array untouched,
  // so this path is a no-op for typical scenes.
  //
  // Pick passes skip GPU culling and hierarchical-Z filtering. Picking must
  // test every command the CPU
  // pass produced, including ones GPU culling would mark as
  // occluded — users can pick objects that are visually behind
  // others (e.g., through transparent overlays). Mismatching the
  // filter sets between render and pick produces ghost picks where
  // a visually-clicked pixel maps to the wrong (or no) feature.
  let activeCommands = commands as CesiumAnyDrawCommand[];
  let activeCount = count;

  // Each frustum keeps its own hysteresis state so
  // a 3-frustum scene with (2400, 500, 800) commands no longer
  // collapses through a single shared `_*Active` flag (which would
  // flip T→F→F within one frame, defeating the purpose of
  // hysteresis).
  //
  // `Scene.gpuCullingHint = "never"` short-circuits all three gates.
  //
  // Picking always bypasses these gates, and does not update them, because
  // the gates from pick passes either, since pick framerate is on-
  // demand and would skew hysteresis on the render path.
  const fIdx = host._currentFrustumIndex;
  const hint =
    (scene as { gpuCullingHint?: "auto" | "always" | "never" })
      .gpuCullingHint ?? "never";
  host._gpuCullingRequestedMode = hint;
  const forceOff = hint === "never";
  const gpuSortProducerRequested = host._gpuSortConsumeMode !== "never";

  let gpuCullActive = false;
  let hiZActive = false;
  let gpuSortActive = false;
  if (!config.picking && !forceOff) {
    gpuCullActive = host._updateActivationGate(
      host._gpuCullActiveByFrustum.get(fIdx) ?? false,
      count,
      WebGPUSceneRenderer.GPU_CULL_THRESHOLD_HI,
      WebGPUSceneRenderer.GPU_CULL_THRESHOLD_LO,
    );
    hiZActive = host._updateActivationGate(
      host._hiZActiveByFrustum.get(fIdx) ?? false,
      count,
      WebGPUSceneRenderer.HI_Z_THRESHOLD_HI,
      WebGPUSceneRenderer.HI_Z_THRESHOLD_LO,
    );
    if (gpuSortProducerRequested) {
      gpuSortActive = host._updateActivationGate(
        host._gpuSortActiveByFrustum.get(fIdx) ?? false,
        count,
        WebGPUSceneRenderer.GPU_SORT_KEYS_THRESHOLD_HI,
        WebGPUSceneRenderer.GPU_SORT_KEYS_THRESHOLD_LO,
      );
    }
  }
  host._gpuCullActiveByFrustum.set(fIdx, gpuCullActive);
  host._hiZActiveByFrustum.set(fIdx, hiZActive);
  host._gpuSortActiveByFrustum.set(fIdx, gpuSortActive);

  if (gpuCullActive) {
    const cv = (scene as { _frameState?: { cullingVolume?: unknown } })
      ?._frameState?.cullingVolume as
      | { planes: Array<{ x: number; y: number; z: number; w: number }> }
      | undefined;
    if (cv && cv.planes && cv.planes.length > 0) {
      // `gpuCullCommands` records a `beginComputePass`
      // ("frustum-N Compute Pass") on the frame encoder; like HiZ/sort it
      // must NOT run while the scene render pass is open (invalidates the
      // whole command buffer → dense-scene black screen). It is
      // asynchronous-latency work that consumes the prior frame's readback
      // synchronously, so bracketing the compute dispatch is sufficient;
      // resume restores the scene pass (loadOp:load) for executeBatch below.
      const wgpuCtx = context as WebGPUContext;
      wgpuCtx.endCurrentRenderPass?.();
      const culled = host.gpuCullCommands(
        activeCommands,
        wgpuCtx,
        cv,
        activeCount,
      );
      host._resumeScenePass(wgpuCtx);
      if (culled !== activeCommands) {
        activeCommands = culled;
        activeCount = culled.length;
      }
    }
  }
  // Apply HiZ visibility on top of the (already CPU + gpuCuller)
  // filtered list. This is a no-op when the per-frustum gate is closed,
  // picking or when no readback is available yet.
  if (hiZActive) {
    const occluded = host._filterByHiZVisibility(activeCommands, activeCount);
    if (occluded !== activeCommands) {
      activeCommands = occluded;
      activeCount = occluded.length;
    }
  }

  // Apply the GPU-produced front-to-back order to the opaque list only when
  // no cull/HiZ filtering dropped commands this frame (`activeCount ===
  // count`): the permutation indexes the ORIGINAL raw `commands` array,
  // so it can only be applied when the executed set is still the full
  // raw set (just possibly copied by the cull/HiZ passes, which
  // preserve order). When filtering dropped commands, cull/HiZ take
  // precedence and the CPU order stands (opaque order is a pure early-Z
  // optimization, so this is correct either way). The consumer defaults to
  // "never"; "auto" remains an explicit threshold probe. See
  // `_applySortedOrder` / `setGpuSortConsumeMode`.
  if (gpuSortActive && activeCount === count) {
    const reordered = host._applySortedOrder(
      commands as CesiumAnyDrawCommand[],
      count,
    );
    if (reordered !== commands && reordered.length === count) {
      activeCommands = reordered;
      activeCount = count;
    }
  }

  executeBatch(
    activeCommands as typeof commands,
    activeCount,
    scene,
    context,
    passState,
  );

  // After this frame's opaque pass writes depth, dispatch the
  // build-pyramid + occlusion test for the NEXT frame using the
  // pre-cull command list so the SOA aligns with what next frame
  // will receive. Below threshold this is a fast no-op.
  //
  // Pick passes skip dispatch because their separate depth target would feed
  // misleading visibility into the next render frame's HiZ
  // filtering. Pick passes also typically run on demand (mouse
  // events) — dispatching there wastes GPU time on a buffer that
  // never feeds a render frame.
  // The producer uses the same per-frustum hysteresis as the consumer.
  // Both hierarchical-Z and GPU-sort-key dispatches record
  // `beginComputePass` on the frame encoder. Doing that while the scene
  // framebuffer render pass is still open is a "CommandEncoder is locked
  // while RenderPassEncoder is open" validation error that invalidates the
  // entire command buffer, black-screening dense WebGPU scenes with at
  // least 2400 opaque commands. Bracket the compute dispatches with
  // endCurrentRenderPass / resumeDefaultRenderPass exactly like the
  // clustered-lighting + velocity compute dispatches do (resume preserves
  // scene-FB contents via loadOp:load, so the frustum loop continues
  // seamlessly). Only pay the pass end/resume when a dispatch will fire.
  if (hiZActive || gpuSortActive) {
    const wgpuCtx = context as WebGPUContext;
    wgpuCtx.endCurrentRenderPass?.();
    if (hiZActive) {
      host._dispatchHiZForNextFrame(
        wgpuCtx,
        commands as CesiumAnyDrawCommand[],
        count,
        frustumCommands,
      );
    }
    if (gpuSortActive) {
      host._dispatchGPUSortKeys(
        wgpuCtx,
        commands as CesiumAnyDrawCommand[],
        count,
      );
    }
    host._resumeScenePass(wgpuCtx);
  }
}

// --- Translucent pass (with OIT integration) ---

// Public because the frustum loop delegates this pass through the renderer.
export function executeSceneTranslucentPass(
  host: WebGPUSceneRenderer,
  frustumCommands: CesiumFrustumCommands,
  config: WebGPURenderFrameConfig,
): void {
  // Preserve the renderer entry point while delegating the pass implementation.
  // The extracted function reaches back via the `TranslucentPassHost`
  // interface for `_oit` (read) and `_deferredOITSplats` (read +
  // null on consume).
  executeTranslucentPass(host, frustumCommands, config);
}

// --- Overlay pass ---

// Public because the post-frustum chain delegates this pass through the renderer.
export function executeSceneOverlayPass(
  host: WebGPUSceneRenderer,
  frustumCommandsList: CesiumFrustumCommands[],
  config: WebGPURenderFrameConfig,
): void {
  const { scene, context, passState } = config;
  // Overlay commands are in the nearest frustum (index 0)
  const nearestFrustum = frustumCommandsList[0];
  if (!nearestFrustum) {
    return;
  }
  const commands = nearestFrustum.commands[Pass.OVERLAY];
  const count: number = nearestFrustum.indices[Pass.OVERLAY];
  if (count === 0) {
    return;
  }
  if (!context.currentRenderPassEncoder) {
    host._resumeScenePass(context);
  }
  context.uniformState?.updatePass(Pass.OVERLAY);
  executeBatch(commands, count, scene, context, passState);
}

// --- Depth plane ---

/** Reserve exact per-frustum uniform slices before encoding any draw. */
export function beginSceneDepthPlanePass(
  host: WebGPUSceneRenderer,
  config: WebGPURenderFrameConfig,
  maximumDraws: number,
): void {
  if (!host._depthPlane || !config.useDepthPlane) {
    return;
  }
  const device: GPUDevice | undefined = config.context._device;
  if (!device) {
    return;
  }
  try {
    host._depthPlane.beginPass(
      config.scene._frameState,
      device,
      Math.max(1, maximumDraws),
    );
  } catch (e: unknown) {
    if (!host._depthPlaneWarned) {
      config.context.log(
        "warn",
        `DepthPlane preparation error (suppressed): ${(e as Error).message}`,
      );
      host._depthPlaneWarned = true;
    }
  }
}

// Public because the frustum loop delegates this pass through the renderer.
export function renderSceneDepthPlane(
  host: WebGPUSceneRenderer,
  config: WebGPURenderFrameConfig,
  passKind: WebGPUDepthPlanePassKind,
): void {
  if (!host._depthPlane || !config.useDepthPlane) {
    return;
  }
  const { scene, context } = config;
  const device: GPUDevice | undefined = context._device;
  if (!device) {
    return;
  }

  try {
    // Update depth plane geometry based on camera
    host._depthPlane.update(scene._frameState, device);

    // Execute depth plane draw into the active render pass
    if (!context.currentRenderPassEncoder) {
      host._resumeScenePass(context);
    }
    const renderPass: GPURenderPassEncoder | undefined =
      context.currentRenderPassEncoder;
    if (renderPass) {
      host._depthPlane.execute(renderPass, passKind);
    }
  } catch (e: unknown) {
    // Depth plane is non-essential — log warning but don't crash rendering
    if (!host._depthPlaneWarned) {
      context.log(
        "warn",
        `DepthPlane error (suppressed): ${(e as Error).message}`,
      );
      host._depthPlaneWarned = true;
    }
  }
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
export function executeSceneEnvironmentalEffects(
  host: WebGPUSceneRenderer,
  config: WebGPURenderFrameConfig,
  cloudFrame: EnvironmentalCloudFrameOutcome,
): void {
  // The implementation has no renderer state dependencies, so it remains a
  // free function behind this stable renderer entry point.
  executeEnvironmentalEffects(config, cloudFrame);
}

const GLOBE_PIPELINE_WARM_MAX_ATTEMPTS = 8;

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
export function warmSceneGlobePipelines(
  host: WebGPUSceneRenderer,
  scene: CesiumScene,
  context: WebGPUContext,
): void {
  if (host._globePipelineWarmAttempts >= GLOBE_PIPELINE_WARM_MAX_ATTEMPTS) {
    return;
  }
  host._globePipelineWarmAttempts++;
  void import("../../Scene/GlobeSurfaceTileProviderRendering.js")
    .then((module) => {
      const warmed = module.warmUpGlobePipelines(context, scene);
      if (warmed > 0) {
        host._globePipelineWarmAttempts = GLOBE_PIPELINE_WARM_MAX_ATTEMPTS;
      }
    })
    .catch(() => {
      // Speculative: the render path builds every variant it needs anyway.
    });
}
