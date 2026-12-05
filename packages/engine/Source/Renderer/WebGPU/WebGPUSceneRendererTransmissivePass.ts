/**
 * Transmissive model draws for the WebGPU frustum loop.
 *
 * A KHR_materials_transmission surface samples the refraction texture, a copy
 * of the scene colour taken by `_captureRefractionScene`. A transmissive
 * command that is not alpha-blended sits in `Pass.OPAQUE`, ahead of the
 * pre-translucent capture, so drawn there it would sample what the previous
 * capture left: the previous frame or the previous frustum, glass included.
 * The loop therefore takes such commands out of the opaque pass and draws them
 * as their own list:
 *
 *   - `collectTransmissiveCommands` finds this frustum's `Pass.OPAQUE`
 *     commands that set `isTransmissive`, and with them the commands of the
 *     same owner that set `_drawsAfterOwnerSurfaces` (a model's silhouette
 *     colour commands, which draw only where the owner's surfaces have not
 *     stamped the stencil), so each owner's silhouette still draws after its
 *     glass, and every command after the first of them that writes no depth
 *     (billboards, labels and points, and in 2D and Columbus view the
 *     overlays that skip the depth test), which no depth test orders against
 *     the glass, so each still draws after the glass it followed;
 *   - `setTransmissiveCommandsEnabled` holds them out of the opaque pass and
 *     puts them back once it has run;
 *   - `drawTransmissiveCommands` captures the scene drawn so far (opaque
 *     geometry, the deferred ocean surfaces and the direct edge pass) and
 *     draws the list in the scene pass, before the Gaussian splats, which
 *     write no depth and would otherwise be covered by glass drawn after them,
 *     and before `Pass.TRANSLUCENT`, whose own capture serves alpha-blended
 *     transmission. It repacks the scene depth after the list; the loop skips
 *     the repacks it replaces, so the list reads the packed depth the opaque
 *     pass reads (the globe and 3D Tiles), except where a deferred ocean's
 *     refraction reads the repack after the opaque pass.
 *
 * Only `Pass.OPAQUE` is scanned. A transmissive command in another pass, a
 * 3D Tiles command among them, keeps its pass. A frame without a transmissive
 * command in `Pass.OPAQUE` does no extra work here: no capture and no break in
 * the scene pass.
 *
 * @module WebGPUSceneRendererTransmissivePass
 */

import Pass from "../../Renderer/Pass.js";
import type { WebGPUContext } from "./WebGPUContext.js";
import type { WebGPUCpuPassProfiler } from "./WebGPUCpuPassProfiler.js";
import type { WebGPUGlobeDepth } from "./WebGPUGlobeDepth.js";
import type { WebGPUSceneFramebuffer } from "./WebGPUSceneFramebuffer.js";
import type { WebGPURenderFrameConfig } from "./WebGPUSceneRenderer.js";

/** The scene-renderer surface the transmissive draws reach back to. */
export interface TransmissivePassHost {
  _globeDepth: WebGPUGlobeDepth | null;
  _sceneFramebuffer: WebGPUSceneFramebuffer | null;
  _cpuPassProfiler: WebGPUCpuPassProfiler;
  _captureRefractionScene(config: WebGPURenderFrameConfig): void;
  _resumeScenePass(context: WebGPUContext): void;
}

/** Draws `count` commands of a list into the active scene pass. */
export type TransmissiveBatchExecutor = (
  commands: CesiumAnyDrawCommand[],
  count: number,
  scene: CesiumScene,
  context: WebGPUContext,
  passState: CesiumPassState,
) => void;

/** The fields of a `Pass.OPAQUE` command the collection reads. */
interface TransmissiveListCandidate {
  isTransmissive?: boolean;
  enabled?: boolean;
  owner?: unknown;
  _drawsAfterOwnerSurfaces?: boolean;
  pipelineWritesDepth?: boolean;
  isWebGPUDrawCommand?: boolean;
  renderState?: { depthMask?: boolean; depthTest?: { enabled?: boolean } };
}

/**
 * Whether a command writes no depth: its pipeline's depth-write flag when it
 * carries one (a `DrawCommand` derives it from its render state); otherwise,
 * for a command that is not a WebGPU draw command (the context builds its
 * pipeline from its render state), whether its render state turns the depth
 * test or the depth mask off, as `DrawCommand` reads it. A command that says
 * neither is taken to write depth.
 */
function writesNoDepth(cmd: TransmissiveListCandidate): boolean {
  if (cmd.pipelineWritesDepth !== undefined) {
    return cmd.pipelineWritesDepth === false;
  }
  if (cmd.isWebGPUDrawCommand === true) {
    return false;
  }
  const renderState = cmd.renderState;
  return (
    renderState?.depthTest?.enabled === false ||
    renderState?.depthMask === false
  );
}

/**
 * The commands among the first `count` of a frustum's `Pass.OPAQUE` list that
 * the transmissive list draws, in their list order:
 *
 *   - every enabled command that sets `isTransmissive`;
 *   - every enabled command that sets `_drawsAfterOwnerSurfaces` and has the
 *     owner of one of those. The model renderer pushes a model's silhouette
 *     colour commands after all of its surface commands, so in list order
 *     each owner's glass draws before its silhouette, as it does in the
 *     opaque pass;
 *   - every enabled command after the first transmissive one that writes no
 *     depth. Nothing but the draw order orders such a command against the
 *     glass, so it keeps its place in the list: after the glass it followed
 *     and before the glass it preceded. A command that writes depth keeps its
 *     place in the opaque pass, where the depth test orders it.
 *
 * @param commands - The frustum's `Pass.OPAQUE` commands.
 * @param count - How many of them are live this frame.
 * @param picking - Whether this is a pick frame; a pick frame keeps every
 *   command in its pass, so it stays pickable.
 * @returns The list, or null when no command sets `isTransmissive`.
 */
export function collectTransmissiveCommands(
  commands: CesiumAnyDrawCommand[] | undefined,
  count: number,
  picking: boolean,
): CesiumAnyDrawCommand[] | null {
  if (picking || !commands || !(count > 0)) {
    return null;
  }
  let owners: unknown[] | null = null;
  let first = -1;
  for (let i = 0; i < count; ++i) {
    const cmd = commands[i] as unknown as TransmissiveListCandidate | undefined;
    if (cmd?.isTransmissive === true && cmd.enabled !== false) {
      if (owners === null) {
        owners = [];
        first = i;
      }
      if (!owners.includes(cmd.owner)) {
        owners.push(cmd.owner);
      }
    }
  }
  if (owners === null) {
    return null;
  }
  const list: CesiumAnyDrawCommand[] = [];
  for (let i = first; i < count; ++i) {
    const cmd = commands[i] as unknown as TransmissiveListCandidate | undefined;
    if (!cmd || cmd.enabled === false) {
      continue;
    }
    if (
      cmd.isTransmissive === true ||
      (cmd._drawsAfterOwnerSurfaces === true &&
        cmd.owner !== undefined &&
        owners.includes(cmd.owner)) ||
      writesNoDepth(cmd)
    ) {
      list.push(commands[i]);
    }
  }
  return list;
}

/**
 * Sets `enabled` on every command of a list: false holds the commands out of
 * the opaque pass, true puts them back after it.
 *
 * @param list - The list from `collectTransmissiveCommands`.
 * @param enabled - The value to set.
 */
export function setTransmissiveCommandsEnabled(
  list: CesiumAnyDrawCommand[] | null,
  enabled: boolean,
): void {
  if (list === null) {
    return;
  }
  for (let i = 0; i < list.length; ++i) {
    (list[i] as unknown as { enabled: boolean }).enabled = enabled;
  }
}

/**
 * Captures the scene colour drawn so far into the refraction texture, draws
 * the transmissive commands into the scene pass, and repacks scene depth when
 * the scene picks, so `pickPosition` resolves on the glass rather than on the
 * scene behind it.
 *
 * @param host - The owning scene renderer.
 * @param config - The frame's render configuration.
 * @param list - The list from `collectTransmissiveCommands`.
 * @param executeList - The scene renderer's batch executor.
 */
export function drawTransmissiveCommands(
  host: TransmissivePassHost,
  config: WebGPURenderFrameConfig,
  list: CesiumAnyDrawCommand[] | null,
  executeList: TransmissiveBatchExecutor,
): void {
  if (list === null || list.length === 0) {
    return;
  }
  const { scene, context, passState } = config;

  // The capture is gated on the frame's transmission flag, which the model
  // renderer sets for every transmissive primitive it draws; the flag is
  // forced for this capture so the list never draws without its backdrop.
  const previousHasTransmission = context._sceneHasTransmission;
  context._sceneHasTransmission = true;
  try {
    host._captureRefractionScene(config);
  } finally {
    context._sceneHasTransmission = previousHasTransmission;
  }

  host._cpuPassProfiler.beginPass("opaque");
  try {
    context.uniformState?.updatePass?.(Pass.OPAQUE);
    executeList(list, list.length, scene, context, passState);
  } finally {
    host._cpuPassProfiler.endPass("opaque");
  }

  // In a frustum whose list draws, the loop leaves the repacks that serve
  // `pickPosition` after the opaque pass and after a deferred ocean surface
  // to this one, so the list's commands read the packed depth published
  // before the opaque pass, as they do when they draw in it. This repack
  // holds the opaque scene, the ocean surface and the list's glass.
  if (host._globeDepth && config.useGlobeDepthFramebuffer && scene._picking) {
    const encoder: GPUCommandEncoder | undefined =
      context._currentCommandEncoder;
    if (encoder) {
      const depthSource: GPUTexture | undefined =
        host._sceneFramebuffer?.colorTarget?.getDepthTexture();
      context.endCurrentRenderPass?.();
      host._globeDepth.executeUpdateDepth(encoder, depthSource);
      host._resumeScenePass(context);
    }
  }
}
