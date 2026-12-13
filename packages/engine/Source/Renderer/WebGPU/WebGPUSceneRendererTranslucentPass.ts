/**
 * Dispatches the translucent pass for `WebGPUSceneRenderer` through one of
 * two paths:
 *
 *   1. Full MRT OIT (McGuire & Bavoil 2013) when the renderer safety gate is
 *      enabled, `WebGPUOIT` is supported, `useOIT` is on, the frame is not a
 *      pick frame, and commands carry `_oitPipeline` variants. Commands that
 *      retain `_shaderCode` can build their OIT variant lazily. The path runs
 *      an accumulation pass and composites it over the scene framebuffer.
 *   2. Back-to-front alpha blending through per-command `executeBatch` when
 *      OIT is unavailable.
 *
 * The host supplies the OIT instance and safety state, scene-color resolve,
 * translucent culling, and any Gaussian splats deferred from the opaque pass.
 * Deferred splats are consumed exactly once, either by OIT accumulation or by
 * the inline fallback.
 *
 * @module WebGPUSceneRendererTranslucentPass
 */

import Pass from "../../Renderer/Pass.js";
import WebGPUBuffer from "./WebGPUBuffer.js";
import { WebGPUOIT } from "./WebGPUOIT.js";
import type { WebGPUContext } from "./WebGPUContext.js";
import {
  executeBatch,
  sortCommandsBackToFront,
  sortGaussianSplatsBackToFront,
  type WebGPURenderFrameConfig,
} from "./WebGPUSceneRenderer.js";

interface TranslucentViewportRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

function clampRect(
  r: TranslucentViewportRect,
  maxW: number,
  maxH: number,
): TranslucentViewportRect {
  const x = Math.max(0, Math.min(maxW, r.x | 0));
  const y = Math.max(0, Math.min(maxH, r.y | 0));
  const width = Math.max(0, Math.min(maxW - x, r.width | 0));
  const height = Math.max(0, Math.min(maxH - y, r.height | 0));
  return { x, y, width, height };
}

function resolveTranslucentViewportAndScissor(
  host: TranslucentPassHost,
  context: WebGPUContext,
  passState: CesiumPassState | undefined,
): {
  viewport?: TranslucentViewportRect;
  scissor?: TranslucentViewportRect;
} {
  const targetW =
    host._width && host._width > 0
      ? host._width
      : (context.drawingBufferWidth ?? 0);
  const targetH =
    host._height && host._height > 0
      ? host._height
      : (context.drawingBufferHeight ?? 0);
  if (targetW <= 0 || targetH <= 0) {
    return {};
  }
  const ps = passState as
    | {
        viewport?: TranslucentViewportRect;
        scissorTest?: {
          enabled?: boolean;
          rectangle?: TranslucentViewportRect;
        };
      }
    | undefined;
  let viewport: TranslucentViewportRect | undefined;
  if (ps?.viewport) {
    viewport = clampRect(ps.viewport, targetW, targetH);
  } else if (
    host._viewportWidth !== undefined &&
    host._viewportHeight !== undefined &&
    host._viewportWidth > 0 &&
    host._viewportHeight > 0
  ) {
    viewport = clampRect(
      {
        x: host._viewportX ?? 0,
        y: host._viewportY ?? 0,
        width: host._viewportWidth,
        height: host._viewportHeight,
      },
      targetW,
      targetH,
    );
  }
  const scissor =
    ps?.scissorTest?.enabled && ps.scissorTest.rectangle
      ? clampRect(ps.scissorTest.rectangle, targetW, targetH)
      : viewport;
  return { viewport, scissor };
}

// Draw commands may carry either a `WebGPUBuffer` wrapper from a primitive or
// collection renderer, or a raw `GPUBuffer` from a model renderer. OIT must
// resolve both forms just like `WebGPUDrawCommand.execute()`; reading
// `.buffer` unconditionally turns a raw model buffer into `undefined`.
function resolveOITBuffer(
  buf: { buffer: GPUBuffer } | GPUBuffer | undefined,
): GPUBuffer | undefined {
  if (!buf) {
    return undefined;
  }
  return buf instanceof WebGPUBuffer
    ? buf.buffer
    : ((buf as { buffer?: GPUBuffer }).buffer ?? (buf as GPUBuffer));
}

/**
 * The SceneRenderer surface used by the translucent pass.
 */
export interface TranslucentPassHost {
  _oit: WebGPUOIT | null;
  _webgpuOITEnabled: boolean;
  _webgpuOITActiveThisFrame: boolean;
  _width?: number;
  _height?: number;
  _viewportX?: number;
  _viewportY?: number;
  _viewportWidth?: number;
  _viewportHeight?: number;
  _deferredOITSplats: {
    commands: CesiumAnyDrawCommand[];
    count: number;
  } | null;
  // Returns the command array and matching count after optional translucent
  // GPU culling. The input array is returned unchanged when the gate is off.
  _maybeGPUCullTranslucent: (
    commands: CesiumAnyDrawCommand[],
    count: number,
    config: WebGPURenderFrameConfig,
  ) => { commands: CesiumAnyDrawCommand[]; count: number };
  // Resolves multisampled scene color only when a consumer needs it.
  _ensureSceneColorResolved: (context: WebGPUContext) => void;
  // Re-opens the offscreen scene render pass with LoadOp "load".
  _resumeScenePass?: (context: WebGPUContext) => void;
  // OIT depth testing needs the scene framebuffer's combined depth-stencil
  // render-pass view. `context._depthStencilView` is a depth-only view intended
  // for shader sampling.
  _sceneFramebuffer?: {
    colorTarget?: {
      getDepthStencilTextureView?: () => GPUTextureView | undefined;
      getColorAttachmentView?: (index?: number) => GPUTextureView | undefined;
    } | null;
  } | null;
}

/**
 * Dispatches `Pass.TRANSLUCENT` for a single frustum.
 *
 * @param host - The owning SceneRenderer (for `_oit` +
 *   `_deferredOITSplats` access).
 * @param frustumCommands - Per-frustum command list bucket.
 * @param config - Render-frame config from `executeCommands`.
 */
export function executeTranslucentPass(
  host: TranslucentPassHost,
  frustumCommands: CesiumFrustumCommands,
  config: WebGPURenderFrameConfig,
): void {
  const { scene, context, passState } = config;
  let commands = frustumCommands.commands[Pass.TRANSLUCENT];
  let count: number = frustumCommands.indices[Pass.TRANSLUCENT];

  // The optional splat-to-OIT path can defer Gaussian splats even when the
  // frame has no ordinary translucent commands. Consume them before any early
  // return so they cannot disappear in a bare-globe splat scene. The inline
  // path preserves WebGL semantics: back-to-front order, scene-pass depth
  // testing, and `Pass.GAUSSIAN_SPLATS` before `Pass.TRANSLUCENT`.
  const executeDeferredSplatsInline = (): void => {
    const deferred = host._deferredOITSplats;
    if (!deferred) {
      return;
    }
    host._deferredOITSplats = null;
    sortGaussianSplatsBackToFront(deferred.commands, deferred.count, scene);
    executeBatch(deferred.commands, deferred.count, scene, context, passState);
  };

  if (count === 0 && !host._deferredOITSplats) {
    return;
  }

  context.uniformState?.updatePass(Pass.TRANSLUCENT);

  // Translucent GPU culling uses its own command-count gate and re-tests
  // commands against the current culling volume. Filtering preserves input
  // order, so both OIT accumulation and back-to-front alpha sorting remain
  // valid. The helper is a no-op during picking, while disabled, or before a
  // fresh readback exists. Deferred splats still need the flush below when the
  // ordinary translucent count is zero.
  if (count > 0) {
    const culled = host._maybeGPUCullTranslucent(commands, count, config);
    if (culled.commands !== commands) {
      commands = culled.commands;
      count = culled.count;
    }
  }

  // Full MRT OIT requires two-target pipeline variants: `rgba16float`
  // accumulation and `r8unorm` revealage. Lazily instantiate `WebGPUOIT` only
  // when at least one translucent command is OIT-eligible so zero-translucent
  // scenes pay 0 bytes. Non-OIT commands in a mixed frustum fall through to
  // sorted alpha blending on the resumed scene pass.
  if (host._webgpuOITEnabled && config.useOIT && !config.picking) {
    let hasEligibleOIT = false;
    for (let ci = 0; ci < count; ci++) {
      const cmd = commands[ci];
      if (cmd?._oitPipeline || (cmd?._shaderCode && cmd?.isWebGPUDrawCommand)) {
        hasEligibleOIT = true;
        break;
      }
    }
    if (!hasEligibleOIT && host._deferredOITSplats) {
      for (let si = 0; si < host._deferredOITSplats.count; si++) {
        const scmd = host._deferredOITSplats.commands[si];
        if (
          scmd?._oitPipeline ||
          (scmd?._shaderCode && scmd?.isWebGPUDrawCommand)
        ) {
          hasEligibleOIT = true;
          break;
        }
      }
    }

    if (hasEligibleOIT && !host._oit && context.device) {
      const targetW =
        host._width && host._width > 0
          ? host._width
          : (context.drawingBufferWidth ?? 0);
      const targetH =
        host._height && host._height > 0
          ? host._height
          : (context.drawingBufferHeight ?? 0);
      const oit = new WebGPUOIT(context);
      oit.update(context.device, targetW, targetH, context._msaaSamples ?? 1);
      host._oit = oit;
    }

    if (host._oit && host._oit.isSupported) {
      let hasOITPipelines = false;
      const activeSampleCount = host._oit.sampleCount;
      const fallbackCommands: CesiumAnyDrawCommand[] = [];
      for (let ci = 0; ci < count; ci++) {
        const cmd = commands[ci];
        if (!cmd) continue;
        const oitCmd = cmd as { _oitPipelineSampleCount?: number };
        if (
          cmd._oitPipeline &&
          (oitCmd._oitPipelineSampleCount ?? activeSampleCount) ===
            activeSampleCount
        ) {
          hasOITPipelines = true;
        } else if (cmd._shaderCode && cmd.isWebGPUDrawCommand && host._oit) {
          const pipelineConfig = cmd._pipelineConfig as
            | {
                label?: string;
                layout: GPUPipelineLayout | "auto";
                vertexBuffers?: GPUVertexBufferLayout[];
                vertexEntryPoint?: string;
                fragmentEntryPoint?: string;
                primitive?: GPUPrimitiveState;
                depthStencil?: GPUDepthStencilState;
                multisample?: GPUMultisampleState;
              }
            | undefined;
          const oitPipeline = host._oit.createOITPipeline(
            context.device,
            cmd._shaderCode,
            pipelineConfig ?? {
              label: cmd.owner?.constructor?.name ?? "auto",
              layout: "auto",
              primitive: { topology: "triangle-list" },
              depthStencil: context.depthFormat
                ? {
                    format: context.depthFormat,
                    depthWriteEnabled: false,
                    depthCompare: "less-equal" as GPUCompareFunction,
                  }
                : undefined,
            },
          );
          if (oitPipeline) {
            cmd._oitPipeline = oitPipeline;
            oitCmd._oitPipelineSampleCount = activeSampleCount;
            hasOITPipelines = true;
          } else {
            fallbackCommands.push(cmd);
          }
        } else {
          fallbackCommands.push(cmd);
        }
      }

      if (!hasOITPipelines && host._deferredOITSplats) {
        for (let si = 0; si < host._deferredOITSplats.count; si++) {
          if (host._deferredOITSplats.commands[si]?._oitPipeline) {
            hasOITPipelines = true;
            break;
          }
        }
      }

      if (hasOITPipelines) {
        const encoder: GPUCommandEncoder | undefined =
          context._currentCommandEncoder;
        const depthView =
          host._sceneFramebuffer?.colorTarget?.getDepthStencilTextureView?.() ??
          context._depthStencilView;
        if (encoder && depthView) {
          context.endCurrentRenderPass?.();

          const { viewport, scissor } = resolveTranslucentViewportAndScissor(
            host,
            context,
            passState,
          );
          const accPassDesc =
            host._oit.getAccumulationPassDescriptor(depthView);
          if (accPassDesc) {
            const accPass = encoder.beginRenderPass(
              context.withRenderPassTimestamps(
                accPassDesc,
                "OIT-Accumulation-Pass",
              ),
            );
            if (viewport) {
              accPass.setViewport(
                viewport.x,
                viewport.y,
                viewport.width,
                viewport.height,
                0,
                1,
              );
            }
            if (scissor) {
              accPass.setScissorRect(
                scissor.x,
                scissor.y,
                scissor.width,
                scissor.height,
              );
            }
            host._webgpuOITActiveThisFrame = true;
            const executeOITCommand = (cmd: CesiumAnyDrawCommand) => {
              if (!cmd?._oitPipeline) return;
              accPass.setPipeline(cmd._oitPipeline);
              const commandBindings = cmd as unknown as {
                bindGroupResolvers?: Array<
                  undefined | (() => GPUBindGroup | null)
                >;
                bindGroupDynamicOffsets?: Array<number[] | undefined>;
                vertexBufferOffsets?: Array<number | undefined>;
                indexBufferOffset?: number;
                firstVertex?: number;
                firstIndex?: number;
                baseVertex?: number;
                firstInstance?: number;
                drawIndirectBuffer?: GPUBuffer | null;
                drawIndirectOffset?: number;
              };
              const resolvers = commandBindings.bindGroupResolvers;
              const dynamicOffsets = commandBindings.bindGroupDynamicOffsets;
              for (let bi = 0; bi < cmd.bindGroups.length; bi++) {
                const resolver = resolvers?.[bi];
                const resolved = resolver ? resolver() : null;
                const offsets = dynamicOffsets?.[bi];
                if (offsets !== undefined) {
                  accPass.setBindGroup(
                    bi,
                    resolved ?? cmd.bindGroups[bi],
                    offsets,
                  );
                } else {
                  accPass.setBindGroup(bi, resolved ?? cmd.bindGroups[bi]);
                }
              }
              const vbOffsets = commandBindings.vertexBufferOffsets;
              for (let vi = 0; vi < cmd.vertexBuffers.length; vi++) {
                accPass.setVertexBuffer(
                  vi,
                  resolveOITBuffer(cmd.vertexBuffers[vi]),
                  vbOffsets?.[vi] ?? 0,
                );
              }
              if (cmd.indexBuffer && cmd.indexCount) {
                accPass.setIndexBuffer(
                  resolveOITBuffer(cmd.indexBuffer)!,
                  cmd.indexFormat ?? "uint16",
                  commandBindings.indexBufferOffset ?? 0,
                );
                if (commandBindings.drawIndirectBuffer) {
                  accPass.drawIndexedIndirect(
                    commandBindings.drawIndirectBuffer,
                    commandBindings.drawIndirectOffset ?? 0,
                  );
                } else {
                  accPass.drawIndexed(
                    cmd.indexCount,
                    cmd.instanceCount ?? 1,
                    commandBindings.firstIndex ?? 0,
                    commandBindings.baseVertex ?? 0,
                    commandBindings.firstInstance ?? 0,
                  );
                }
              } else if (commandBindings.drawIndirectBuffer) {
                accPass.drawIndirect(
                  commandBindings.drawIndirectBuffer,
                  commandBindings.drawIndirectOffset ?? 0,
                );
              } else if (cmd.vertexCount) {
                accPass.draw(
                  cmd.vertexCount,
                  cmd.instanceCount ?? 1,
                  commandBindings.firstVertex ?? 0,
                  commandBindings.firstInstance ?? 0,
                );
              }
            };

            for (let ci = 0; ci < count; ci++) {
              const cmd = commands[ci];
              if (cmd?.isWebGPUDrawCommand && cmd._oitPipeline) {
                executeOITCommand(cmd);
              }
            }

            const deferredSplats = host._deferredOITSplats;
            const deferredFallback: CesiumAnyDrawCommand[] = [];
            if (deferredSplats) {
              for (let si = 0; si < deferredSplats.count; si++) {
                const scmd = deferredSplats.commands[si];
                if (scmd?._oitPipeline) {
                  executeOITCommand(scmd);
                } else if (scmd) {
                  deferredFallback.push(scmd);
                }
              }
              host._deferredOITSplats =
                deferredFallback.length > 0
                  ? {
                      commands: deferredFallback,
                      count: deferredFallback.length,
                    }
                  : null;
            }

            accPass.end();

            const sceneColorAttachmentView =
              host._sceneFramebuffer?.colorTarget?.getColorAttachmentView?.(
                0,
              ) ?? context._sceneColorView;
            const sceneColorFormat = context._sceneColorFormat ?? "bgra8unorm";
            if (sceneColorAttachmentView) {
              host._oit.executeComposite(
                encoder,
                sceneColorAttachmentView,
                sceneColorFormat,
                viewport,
                scissor,
              );
              (
                context as unknown as { _sceneColorResolvePending?: boolean }
              )._sceneColorResolvePending = true;
            }
          }

          if (host._resumeScenePass) {
            host._resumeScenePass(context);
          } else {
            context.resumeDefaultRenderPass?.();
          }
          executeDeferredSplatsInline();
          if (fallbackCommands.length > 0) {
            executeOrderedTranslucentCommands(
              fallbackCommands,
              fallbackCommands.length,
              scene,
              context,
              passState,
            );
          }
          return;
        }
      }
    }
  }

  // When OIT does not run, consume deferred splats inline before translucent
  // alpha blending. This matches WebGL pass order and composes splats under
  // the fallback that follows.
  executeDeferredSplatsInline();
  if (count === 0) {
    return;
  }

  executeOrderedTranslucentCommands(commands, count, scene, context, passState);
}

/**
 * Execute translucent commands while keeping translucent globe back-face (`0`)
 * and front-face (`1`) draws ordered ahead of distance-sorted translucent
 * overlays, without letting distance sorting interleave globe faces.
 */
function executeOrderedTranslucentCommands(
  commands: CesiumAnyDrawCommand[],
  count: number,
  scene: CesiumScene,
  context: WebGPUContext,
  passState: CesiumPassState,
): void {
  let hasGlobeTranslucent = false;
  for (let i = 0; i < count; i++) {
    if (
      (commands[i] as { _globeTranslucentOrder?: number })
        ?._globeTranslucentOrder !== undefined
    ) {
      hasGlobeTranslucent = true;
      break;
    }
  }
  if (!hasGlobeTranslucent) {
    sortCommandsBackToFront(commands, count, scene);
    executeBatch(commands, count, scene, context, passState);
    return;
  }

  const globeBack: CesiumAnyDrawCommand[] = [];
  const globeFront: CesiumAnyDrawCommand[] = [];
  const other: CesiumAnyDrawCommand[] = [];
  for (let i = 0; i < count; i++) {
    const cmd = commands[i];
    const order = (cmd as { _globeTranslucentOrder?: number })
      ?._globeTranslucentOrder;
    if (order === 0) {
      globeBack.push(cmd);
    } else if (order === 1) {
      globeFront.push(cmd);
    } else {
      other.push(cmd);
    }
  }
  if (globeBack.length > 0) {
    executeBatch(globeBack, globeBack.length, scene, context, passState);
  }
  if (globeFront.length > 0) {
    executeBatch(globeFront, globeFront.length, scene, context, passState);
  }
  if (other.length > 0) {
    sortCommandsBackToFront(other, other.length, scene);
    executeBatch(other, other.length, scene, context, passState);
  }
}
