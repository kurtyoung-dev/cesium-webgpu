/// <reference types="@webgpu/types" />
/**
 * The frame entry of `WebGPUPostProcessPipeline.execute`.
 *
 * `executePostProcessFrame(host, …)` runs one post-process frame. It records
 * the scene color texture for the auto-exposure dispatch, refuses a null
 * source or destination view with a permanent error, and brackets the frame
 * graph's frame. Inside the bracket, a frame with no stage that would draw, no
 * enabled auto-exposure and no auxiliary node copies the source to the
 * destination through the identity blit; any other frame runs the linear chain
 * and the display tail of `WebGPUPostProcessFrameChain`. It takes the pipeline
 * as a {@link FrameEntryHost}; the pipeline's `execute`, which keeps the public
 * signature, passes itself.
 *
 * @module WebGPUPostProcessFrameEntry
 */

import type { IdentityBlitColorModeValue } from "./WebGPUPostProcessFormatPipelines.js";
import {
  executeDisplayTail,
  executeLinearChain,
  type FrameChainHost,
} from "./WebGPUPostProcessFrameChain.js";
import type { WebGPUPostProcessFrameGraph } from "./WebGPUPostProcessFrameGraph.js";

/**
 * The pipeline state the frame entry reads: the frame chain's, which it passes
 * on, with the members the identity-blit decision and its plan key read typed
 * as the pipeline declares them.
 * `WebGPUPostProcessPipeline` satisfies it and passes itself.
 */
export interface FrameEntryHost extends FrameChainHost {
  _canvasFormat: GPUTextureFormat;
  _frameGraph: WebGPUPostProcessFrameGraph;
  _height: number;
  _identityColorMode: IdentityBlitColorModeValue;
  _intermediateFormat: GPUTextureFormat;
  _width: number;
  readonly hasNonInertActiveStages: boolean;
}

/**
 * Run one post-process frame of `host` from `sourceView` to `destView`. The
 * parameters after the host are those of `WebGPUPostProcessPipeline.execute`,
 * in the same order.
 */
export function executePostProcessFrame(
  host: FrameEntryHost,
  encoder: GPUCommandEncoder,
  sourceView: GPUTextureView,
  destView: GPUTextureView,
  depthView?: GPUTextureView | null,
  sourceTexture?: GPUTexture | null,
  motionView?: GPUTextureView | null,
  gBufferNormalView?: GPUTextureView | null,
): void {
  // Store the scene color texture for auto-exposure dispatch.
  // When sourceTexture is provided, auto-exposure can dispatch its
  // compute passes against the raw scene framebuffer.
  if (sourceTexture) {
    host._lastSceneColorTexture = sourceTexture;
  }
  // Permanent sentinel: catch null views, which would otherwise produce a
  // black canvas with no error message at all. Deliberately not debug-only,
  // because a null view here always means broken output.
  if (!sourceView || !destView) {
    console.error(
      `[CesiumJS:PostProcess] execute() called with null views — ` +
        `source=${!!sourceView} dest=${!!destView}. ` +
        `The canvas will be BLACK. Check that the scene framebuffer ` +
        `is initialized and the canvas swap chain texture is valid.`,
    );
    return;
  }

  const fg = host._frameGraph;
  if (fg && !fg.beginFrame()) {
    return;
  }
  try {
    // WebGPU ALWAYS needs at least an identity blit from the scene
    // framebuffer to the canvas swap chain — even when zero post-process
    // effects are enabled. WebGL can render directly to the backbuffer,
    // but WebGPU renders to an offscreen scene FB and the post-process
    // pipeline is the ONLY path that copies it to the visible canvas.
    // Without this guard the canvas stays black when no effects are on.
    if (
      !host.hasNonInertActiveStages &&
      !host._autoExposure?.enabled &&
      (fg?.auxiliaryNodes.length ?? 0) === 0
    ) {
      fg?.getOrCompilePlan(
        `identity|${host._width}x${host._height}|${host._intermediateFormat}|${host._canvasFormat}|${host._identityColorMode}`,
        () => ({
          nodes: [
            {
              id: "PostProcess-IdentityBlit",
              reads: ["scene_color"],
              writes: ["canvas_present"],
              nonCullable: true,
            },
          ],
          resources: new Map([
            [
              "scene_color",
              {
                id: "scene_color",
                imported: true,
                virtualOnly: false,
                historyPersistent: false,
                transientDesc: null,
              },
            ],
            [
              "canvas_present",
              {
                id: "canvas_present",
                imported: true,
                virtualOnly: false,
                historyPersistent: false,
                transientDesc: null,
              },
            ],
          ]),
        }),
      );
      host._executeCopyStage(encoder, sourceView, destView);
      return;
    }

    const depth = depthView ?? null;
    const currentView = executeLinearChain(
      host,
      encoder,
      sourceView,
      depth,
      motionView,
      gBufferNormalView,
    );
    executeDisplayTail(host, encoder, currentView, destView, depth);
  } finally {
    fg?.endFrame();
  }
}
