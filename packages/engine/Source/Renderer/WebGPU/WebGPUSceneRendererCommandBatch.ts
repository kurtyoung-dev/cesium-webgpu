/// <reference types="@webgpu/types" />
/**
 * The per-frame configuration type, command-variant selection, the back-to-front
 * and front-to-back command sorts, and the batched, indirect, depth-only and
 * translucent command executors of `WebGPUSceneRenderer`.
 *
 * @private
 */
import { normalizeCommandOrderingList } from "../../Renderer/CommandOrdering.js";
import {
  backToFront as _commandSorterBackToFront,
  backToFrontSplats as _commandSorterBackToFrontSplats,
  frontToBack as _commandSorterFrontToBack,
} from "../../Scene/CommandSorter.js";
import type { WebGPUContext } from "./WebGPUContext.js";

/**
 * Configuration for a single frame's rendering.
 */
export interface WebGPURenderFrameConfig {
  scene: CesiumScene;
  context: WebGPUContext;
  passState: CesiumPassState;
  backgroundColor: { red: number; green: number; blue: number; alpha: number };
  picking: boolean;
  useGlobeDepthFramebuffer: boolean;
  clearGlobeDepth: boolean;
  useOIT: boolean;
  useDepthPlane: boolean;
  useInvertClassification: boolean;
  usePostProcess?: boolean;
  useHDR?: boolean;
  shadowState?: CesiumFrameState["shadowState"];
  // Scene 2D infinite-scroll wrapping.
  // `execute2DViewportCommands` (ViewportExecutor.js) renders the 2D map in
  // two viewport halves through two `executeCommands` calls per frame, each with
  // its own off-center frustum + `passState.viewport` sub-rect. WebGL
  // accumulates both halves into one framebuffer (clear on the first half
  // only). The WebGPU renderer mirrors that by accumulating both halves into
  // the scene framebuffer and blitting once:
  //   - `sceneFbLoad`: when true, open the scene-FB pass with color
  //     loadOp="load" (preserve the first half) instead of "clear". Set on the
  //     second half. Undefined/false means clear for a single-pass frame.
  //   - `deferComposite`: when true, skip the post-frustum chain (env effects,
  //     composite, velocity, post-process blit) and the performance-manager
  //     endFrame so the first half just accumulates into the scene FB. Set on
  //     the first half of a split. The second (or single) pass runs the chain,
  //     which blits the fully-accumulated scene FB once.
  // The performance-manager beginFrame is correspondingly skipped on the
  // second half. CPU pass accounting is owned by the outer Scene frame, so
  // both viewport halves naturally accumulate into one logical sample.
  sceneFbLoad?: boolean;
  deferComposite?: boolean;
}

// A module-level weak map keeps warning state per context without adding
// ad-hoc properties or `as any` casts to the context itself.
const _warnedCommandsMap = new WeakMap<WebGPUContext, Set<string>>();
function _getWarnedCommands(context: WebGPUContext): Set<string> {
  let set = _warnedCommandsMap.get(context);
  if (!set) {
    set = new Set();
    _warnedCommandsMap.set(context, set);
  }
  return set;
}

/**
 * Backend-agnostic derived-command dispatcher that mirrors the
 * polymorphic selection in {@link Scene/SceneRenderer.js#executeCommand}
 * so WebGPU honours `logDepth` / `hdr` / `picking` / `pickingMetadata` /
 * `depth-only` / `shadows.receive` variants when a feature renderer has
 * populated them on the command.
 *
 * Empty `derivedCommands` (the common case for WebGPU-native feature
 * renderers that handle variants internally) falls through to the base
 * command, keeping their execute path unchanged.
 *
 * `isPickPass = true` is how `_executePickBatch` signals that it is
 * rendering to the pick FBO; the WebGL path infers this from
 * `frameState.passes.pick`, but the WebGPU pick pass runs as a separate
 * branch so we pass the signal explicitly to keep the dispatcher a pure
 * function.
 */
// The pick-pass module and `executeWebGPUCommand` share this dispatcher so
// both paths select derived commands identically.
export function selectCommandVariant(
  command: CesiumAnyDrawCommand,
  scene: CesiumScene,
  isPickPass: boolean,
  /**
   * Select the snapping variant instead of the
   * pick variant. Deliberately a caller-supplied axis rather than a read of
   * `frameState.passes.snap`: a snapping mini-frame runs two phases over the
   * same frame state, and the occluder phase must keep selecting the ordinary
   * pick variants (that is what writes the depth the payload phase tests
   * against). Only the payload phase passes `true`, so every non-snap caller
   * and the occluder phase keep selecting their ordinary variants.
   */
  snapVariant: boolean = false,
): CesiumAnyDrawCommand {
  const derived = command.derivedCommands;
  if (!derived) {
    return command;
  }

  const frameState = scene.frameState;
  const passes = frameState.passes;
  const isPicking = isPickPass || passes.pick || passes.pickVoxel;
  const isDepth = passes.depth;
  let cmd: CesiumAnyDrawCommand = command;

  // Log depth is a depth-write variant — swap before the other gates so
  // downstream reads see the log-depth command's own `derivedCommands` chain
  // (matching SceneRenderer.executeCommand line 49-51). During a pick pass,
  // the pick command is attached to the base command's
  // `derivedCommands.picking.pickCommand` (attachPickToColorCommand), not to
  // the log-depth variant. Swapping first hides it, so the pick check below
  // falls through and returns the log-depth color command — whose MRT
  // scene-framebuffer attachments are incompatible with the single-target
  // pick render pass, so WebGPU drops every pick draw and the pick FBO stays
  // empty, making every pick return undefined. The pick pass renders its
  // own self-consistent depth in the pick FBO, so it doesn't need the
  // log-depth variant.
  if (frameState.useLogDepth && !isPicking && derived.logDepth?.command) {
    cmd = derived.logDepth.command;
  }

  // HDR variant — only swap when rendering to an HDR framebuffer, which
  // never happens during pick/depth/pickVoxel passes.
  const hdrVariant = cmd.derivedCommands?.hdr?.command;
  if (!isPicking && !isDepth && scene.highDynamicRange && hdrVariant) {
    cmd = hdrVariant;
  }

  // Pick / depth passes short-circuit: if the command has the right
  // variant, use it; otherwise fall through to the base command so the
  // dispatcher never silently drops a command (same as WebGL).
  if (isPicking || isDepth) {
    const d = cmd.derivedCommands;
    if (isPicking && !isDepth) {
      // Snapping payload phase. A command with a
      // snap variant renders it (writing the RGBA32F snap payload); a command
      // without one returns unchanged, which the pass executor reads as "skip"
      // — its occlusion contribution was already made in the occluder phase,
      // and its pick pipeline targets an incompatible attachment format. This
      // short-circuits ahead of the metadata/pick slots so a snapping pass can
      // never accidentally dispatch an RGBA8 pick pipeline into the RGBA32F
      // payload pass.
      if (snapVariant) {
        const snapCommand = d?.snapping?.snapCommand;
        return snapCommand ?? cmd;
      }
      if (
        frameState.pickingMetadata &&
        d?.pickingMetadata?.pickMetadataCommand
      ) {
        return d.pickingMetadata.pickMetadataCommand;
      }
      // Route to the hover or precise pick variant when the scene-level mode
      // flag is set.
      // Falls through to default pickCommand if the requested variant
      // isn't materialized (e.g., precise pass 1 fallback for
      // OPAQUE/MASK alphaMode where there's no separate pass 2).
      //
      // For 'precise' mode the dispatcher returns pass 1 here. The
      // pick-pass executor (WebGPUSceneRendererPickPass) detects
      // `precisePass2Command` after the dispatch and emits it as a
      // follow-up draw within the same render pass — see
      // `executePickPassCommand` for the 2-pass coordination.
      const pickMode = frameState.passes.pickMode;
      if (!frameState.pickingMetadata && d?.picking) {
        const picking = d.picking;
        // A pickVoxel pass routes to the per-cell
        // pick variant (packs {megatextureIndex, sampleIndex} like WebGL's
        // VoxelFS.glsl PICKING_VOXEL branch) ahead of the object-pick color.
        // Additive: only voxel commands populate the slot; every other
        // command keeps falling through to its regular pickCommand —
        // mirroring WebGL, where the pickVoxel pass renders non-voxel
        // commands' regular pick IDs (SceneRenderer executeIdCommand).
        if (passes.pickVoxel && picking.pickVoxelCommand) {
          return picking.pickVoxelCommand;
        }
        if (pickMode === "hover" && picking.pickHoverCommand) {
          return picking.pickHoverCommand;
        }
        if (pickMode === "precise" && picking.pickPrecisePass1Command) {
          return picking.pickPrecisePass1Command;
        }
        if (picking.pickCommand) {
          return picking.pickCommand;
        }
      }
    } else if (d?.depth?.depthOnlyCommand) {
      return d.depth.depthOnlyCommand;
    }
    return cmd;
  }

  // Shadow receive variant — only on render passes when shadows are
  // enabled and the command opts in via `receiveShadows`.
  const shadowState = frameState.shadowState;
  const shadowReceive = cmd.derivedCommands?.shadows?.receiveCommand;
  if (shadowState?.lightShadowsEnabled && cmd.receiveShadows && shadowReceive) {
    return shadowReceive;
  }

  return cmd;
}

function executeWebGPUCommand(
  command: CesiumAnyDrawCommand,
  scene: CesiumScene,
  context: WebGPUContext,
  passState: CesiumPassState,
): void {
  if (scene.debugCommandFilter && !scene.debugCommandFilter(command)) {
    return;
  }

  // Run the base command through the derived-command dispatcher so
  // WebGPU inherits WebGL's logDepth/hdr/shadows-receive variant selection.
  const dispatched = selectCommandVariant(command, scene, false);

  // Detect command type via duck-typing:
  // - WebGPU commands have `pipeline` or `_pipeline` -> execute(renderPass, context)
  // - WebGL commands have `shaderProgram` -> execute(context, passState)
  // - isWebGPUDrawCommand also supported for backwards compat
  const isGPU =
    dispatched.isWebGPUDrawCommand === true ||
    dispatched.pipeline !== undefined ||
    dispatched._pipeline !== undefined;

  if (isGPU) {
    const renderPass = context.currentRenderPassEncoder;
    if (renderPass) {
      dispatched.execute(renderPass, context);
    }
    return;
  }
  if (dispatched.execute) {
    dispatched.execute(context, passState);
    return;
  }
}

/**
 * Back-to-front comparator delegating to `Scene/CommandSorter.js#backToFront`
 * for WebGL-parity semantics: sortLayer → sortKey → sortPriority →
 * eye-distance-squared. CommandSorter preserves the ordering prefix and safely
 * returns zero for the distance term when a WebGPU command lacks a sphere.
 */
function _backToFrontComparator(
  a: CesiumAnyDrawCommand,
  b: CesiumAnyDrawCommand,
  position: { x: number; y: number; z: number },
): number {
  return _commandSorterBackToFront(a, b, position);
}

/**
 * Gaussian splat comparator delegating to
 * `Scene/CommandSorter.js#backToFrontSplats`. Splats sort on raw center
 * rather than `distanceSquaredTo(sphere)` because their bounding volume
 * is usually an oriented box whose center better reflects draw depth
 * than a conservative sphere radius would.
 */
function _backToFrontSplatsComparator(
  a: CesiumAnyDrawCommand,
  b: CesiumAnyDrawCommand,
  position: { x: number; y: number; z: number },
): number {
  return _commandSorterBackToFrontSplats(a, b, position);
}

function _frontToBackComparator(
  a: CesiumAnyDrawCommand,
  b: CesiumAnyDrawCommand,
  position: { x: number; y: number; z: number },
): number {
  return _commandSorterFrontToBack(a, b, position);
}

type ActiveCommandComparator = (
  a: CesiumAnyDrawCommand,
  b: CesiumAnyDrawCommand,
  position: { x: number; y: number; z: number },
) => number;

const activeSortScratch = new WeakMap<
  CesiumAnyDrawCommand[],
  CesiumAnyDrawCommand[]
>();

function sortActiveCommandRange(
  commands: CesiumAnyDrawCommand[],
  count: number,
  comparator: ActiveCommandComparator,
  position: { x: number; y: number; z: number },
): void {
  normalizeCommandOrderingList(commands, count);
  let scratch = activeSortScratch.get(commands);
  if (!scratch) {
    scratch = [];
    activeSortScratch.set(commands, scratch);
  }
  if (scratch.length < count) {
    scratch.length = count;
  }

  let source = commands;
  let target = scratch;
  for (let width = 1; width < count; width *= 2) {
    for (let left = 0; left < count; left += width * 2) {
      const middle = Math.min(left + width, count);
      const right = Math.min(left + width * 2, count);
      let leftIndex = left;
      let rightIndex = middle;
      for (let output = left; output < right; output++) {
        if (
          rightIndex >= right ||
          (leftIndex < middle &&
            comparator(source[leftIndex], source[rightIndex], position) <= 0)
        ) {
          target[output] = source[leftIndex++];
        } else {
          target[output] = source[rightIndex++];
        }
      }
    }
    const previousSource = source;
    source = target;
    target = previousSource;
  }
  if (source !== commands) {
    for (let i = 0; i < count; i++) {
      commands[i] = source[i];
    }
  }
}

/**
 * Sort the first `count` entries of `commands` back-to-front by eye distance.
 * Slots at [count, length) are preserved for next-frame command reuse.
 * Without OIT, alpha compositing is order-dependent — overlapping translucent
 * geometry renders wrong in command-push order.
 */
// The translucent-pass module and the in-file alpha-blend fallback share this
// sorter so their back-to-front ordering cannot diverge.
export function sortCommandsBackToFront(
  commands: CesiumAnyDrawCommand[],
  count: number,
  scene: CesiumScene,
): void {
  if (count <= 1 || !scene?.camera?.positionWC) {
    return;
  }
  sortActiveCommandRange(
    commands,
    count,
    _backToFrontComparator,
    scene.camera.positionWC,
  );
}

/** Sort active pick/depth commands front-to-back for early-Z and nearest wins. */
export function sortCommandsFrontToBack(
  commands: CesiumAnyDrawCommand[],
  count: number,
  scene: CesiumScene,
): void {
  if (count <= 1 || !scene?.camera?.positionWC) {
    return;
  }
  sortActiveCommandRange(
    commands,
    count,
    _frontToBackComparator,
    scene.camera.positionWC,
  );
}

/**
 * Gaussian-splat-specific back-to-front sort — uses `backToFrontSplats` so
 * the camera-distance metric comes from the box center, not the sphere's
 * conservative `distanceSquaredTo`.
 */
// The per-frustum loop and the inline path share this splat-distance sorter.
export function sortGaussianSplatsBackToFront(
  commands: CesiumAnyDrawCommand[],
  count: number,
  scene: CesiumScene,
): void {
  if (count <= 1 || !scene?.camera?.positionWC) {
    return;
  }
  sortActiveCommandRange(
    commands,
    count,
    _backToFrontSplatsComparator,
    scene.camera.positionWC,
  );
}

// The globe-pass module uses the same dispatcher as the other scene passes.
export function executeBatch(
  commands: CesiumAnyDrawCommand[],
  count: number,
  scene: CesiumScene,
  context: WebGPUContext,
  passState: CesiumPassState,
): void {
  for (let i = 0; i < count; i++) {
    try {
      executeWebGPUCommand(commands[i], scene, context, passState);
    } catch (e: unknown) {
      // Log once per command type rather than flooding — the command might
      // fail every frame, but we don't want to stop all rendering.
      const cmd = commands[i];
      const label =
        cmd?.owner?.constructor?.name ?? cmd?.constructor?.name ?? "unknown";
      const warned = _getWarnedCommands(context);
      const msg = (e as Error).message;
      const key = `${label}:${msg?.substring(0, 60)}`;
      if (!warned.has(key)) {
        warned.add(key);
        context.log?.("warn", `Command execution failed (${label}): ${msg}`);
      }
    }
  }
}

/**
 * Indirect-draw fast path for tile passes.
 *
 * Walks the command list and groups consecutive commands that share the
 * same pipeline and bind group identity and that already have an attached
 * indexed vertex/index buffer pair. Each homogeneous run is submitted to
 * `WebGPUIndirectDrawManager.submitBatch()` and executed via a single
 * `executeBatchIndexed()` call on the active render pass — collapsing N
 * setPipeline/setBindGroup/draw calls into 1 setPipeline + 1 setBindGroup
 * + N drawIndexedIndirect.
 *
 * Anything that doesn't fit (heterogeneous neighbour, missing index
 * buffer, command without `instanceCount`/`indexCount` fields, or a
 * one-element "run") falls back to the per-command executeBatch path.
 *
 * Activation is resolved by the contained tile policy before this function is
 * called. The legacy context boolean maps `false -> never` and
 * `true -> always`; an internal `auto` value remains available for threshold
 * characterization. The existing per-command path is the default.
 */
// The 3D Tiles pass module shares this fast path with the in-file pass runner.
export function executeBatchIndirect(
  commands: CesiumAnyDrawCommand[],
  count: number,
  scene: CesiumScene,
  context: WebGPUContext,
  passState: CesiumPassState,
): void {
  const renderPass = context.currentRenderPassEncoder;
  const manager = context.indirectDrawManager;
  if (!renderPass || !manager) {
    executeBatch(commands, count, scene, context, passState);
    return;
  }

  // Reset the manager once per pass invocation. The manager owns its
  // staging buffer + GPU indirect buffer, so the cost is a counter reset.
  manager.beginFrame();

  let runStart = 0;
  while (runStart < count) {
    const head = commands[runStart];
    if (
      !head ||
      !head.isWebGPUDrawCommand ||
      !head.indexBuffer ||
      head.indexCount === undefined ||
      !(head.pipeline || head._pipeline)
    ) {
      try {
        executeWebGPUCommand(head, scene, context, passState);
      } catch (e: unknown) {
        const warned = _getWarnedCommands(context);
        const label =
          head?.owner?.constructor?.name ??
          head?.constructor?.name ??
          "unknown";
        const msg = (e as Error).message;
        const key = `${label}:${msg?.substring(0, 60)}`;
        if (!warned.has(key)) {
          warned.add(key);
          context.log?.(
            "warn",
            `Indirect path command failed (${label}): ${msg}`,
          );
        }
      }
      runStart++;
      continue;
    }

    // Greedily extend the run while neighbours share pipeline + bind
    // groups + index buffer (the three things that drawIndexedIndirect
    // pulls from the bound state rather than the per-call params).
    const headPipeline = head.pipeline ?? head._pipeline;
    const headBindGroups = head.bindGroups;
    const headDynamicOffsets = head.bindGroupDynamicOffsets;
    const headVertexBuffers = head.vertexBuffers;
    const headIndexBuffer = head.indexBuffer;
    const headIndexFormat = head.indexFormat ?? "uint16";

    let runEnd = runStart + 1;
    while (runEnd < count) {
      const next = commands[runEnd];
      if (!next || !next.isWebGPUDrawCommand) {
        break;
      }
      const nextPipeline = next.pipeline ?? next._pipeline;
      if (nextPipeline !== headPipeline) {
        break;
      }
      if (next.indexBuffer !== headIndexBuffer) {
        break;
      }
      // Cheap structural check on bind groups: same length, same refs.
      if (!sameBindGroupArray(next.bindGroups, headBindGroups)) {
        break;
      }
      // Bind-group identity alone is insufficient. Under a
      // dynamic-offset arena two different models on the same ring page share
      // one group-0 bind group and differ only in their byte offset, so
      // merging them into one run would draw the second with the first's
      // camera block. The offsets are part of the bound state a
      // `drawIndexedIndirect` inherits, so they must match to merge.
      if (
        !sameDynamicOffsetArray(
          next.bindGroupDynamicOffsets,
          headDynamicOffsets,
        )
      ) {
        break;
      }
      if (!sameVertexBufferArray(next.vertexBuffers, headVertexBuffers)) {
        break;
      }
      if ((next.indexFormat ?? "uint16") !== headIndexFormat) {
        break;
      }
      runEnd++;
    }

    const runLen = runEnd - runStart;
    if (runLen < 2) {
      // No batching benefit — execute as a normal draw and continue.
      try {
        executeWebGPUCommand(head, scene, context, passState);
      } catch (e: unknown) {
        // A run of one still failed to draw, so report it through the same
        // deduped channel as the non-batchable head above. Swallowing it here
        // made an identical throw silent at every log level purely because
        // the command happened not to merge with a neighbour.
        const warned = _getWarnedCommands(context);
        const label =
          head?.owner?.constructor?.name ??
          head?.constructor?.name ??
          "unknown";
        const msg = (e as Error).message;
        const key = `${label}:${msg?.substring(0, 60)}`;
        if (!warned.has(key)) {
          warned.add(key);
          context.log?.(
            "warn",
            `Indirect path command failed (${label}): ${msg}`,
          );
        }
      }
      runStart = runEnd;
      continue;
    }

    // Submit the homogeneous slice to the indirect manager and execute it.
    const slice = commands.slice(runStart, runEnd);
    const firstIndex = manager.submitBatch(slice);
    if (firstIndex < 0) {
      // Overflow — fall back to per-command for this run only.
      for (let i = runStart; i < runEnd; i++) {
        executeWebGPUCommand(commands[i], scene, context, passState);
      }
      runStart = runEnd;
      continue;
    }
    manager.flush();

    // Bind the shared state once and emit the indirect draws.
    renderPass.setPipeline(headPipeline);
    if (headBindGroups) {
      for (let g = 0; g < headBindGroups.length; g++) {
        // Every command in this run carries identical
        // dynamic offsets above, so binding the head's is binding all of them.
        const offsets = headDynamicOffsets?.[g];
        if (offsets !== undefined) {
          renderPass.setBindGroup(g, headBindGroups[g], offsets);
        } else {
          renderPass.setBindGroup(g, headBindGroups[g]);
        }
      }
    }
    if (headVertexBuffers) {
      for (let v = 0; v < headVertexBuffers.length; v++) {
        renderPass.setVertexBuffer(
          v,
          (headVertexBuffers[v] as { buffer: GPUBuffer }).buffer,
        );
      }
    }
    renderPass.setIndexBuffer(
      (headIndexBuffer as { buffer: GPUBuffer }).buffer,
      headIndexFormat,
    );
    manager.executeBatchIndexed(renderPass, firstIndex, runLen);

    runStart = runEnd;
  }
}

function sameBindGroupArray(
  a: ReadonlyArray<unknown> | undefined,
  b: ReadonlyArray<unknown> | undefined,
): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b || a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Structural equality for per-group dynamic-offset arrays. Compares by value,
 * not by reference: two commands built from the same arena slice
 * legitimately hold different array instances holding the same offset, and
 * refusing to merge those would silently undo the indirect batching win.
 */
function sameDynamicOffsetArray(
  a: ReadonlyArray<number[] | undefined> | undefined,
  b: ReadonlyArray<number[] | undefined> | undefined,
): boolean {
  if (a === b) {
    return true;
  }
  const aLength = a?.length ?? 0;
  const bLength = b?.length ?? 0;
  if (aLength !== bLength) {
    return false;
  }
  for (let i = 0; i < aLength; i++) {
    const ai = a![i];
    const bi = b![i];
    if (ai === bi) {
      continue;
    }
    if (ai === undefined || bi === undefined) {
      return false;
    }
    if (ai.length !== bi.length) {
      return false;
    }
    for (let j = 0; j < ai.length; j++) {
      if (ai[j] !== bi[j]) {
        return false;
      }
    }
  }
  return true;
}

function sameVertexBufferArray(
  a: ReadonlyArray<unknown> | undefined,
  b: ReadonlyArray<unknown> | undefined,
): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b || a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Execute commands as depth-only derived variants.
 * Used for globe depth pass — renders only to depth buffer (no color writes).
 */
function executeBatchDepthOnly(
  commands: CesiumAnyDrawCommand[],
  count: number,
  scene: CesiumScene,
  context: WebGPUContext,
  passState: CesiumPassState,
): void {
  for (let i = 0; i < count; i++) {
    const cmd = commands[i];
    if (!cmd) {
      continue;
    }
    // Mark command for depth-only pipeline variant selection
    const savedDepthOnly = cmd._depthOnly;
    const savedColorWrite = cmd._colorWriteMask;
    cmd._depthOnly = true;
    cmd._colorWriteMask = 0;
    executeWebGPUCommand(cmd, scene, context, passState);
    cmd._depthOnly = savedDepthOnly;
    cmd._colorWriteMask = savedColorWrite;
  }
}

/**
 * Execute commands with translucency-derived blend state.
 * Used for globe translucency — selects blend/cull/depth based on
 * the _webgpuTranslucencyDerived type marker.
 */
// The globe-pass module shares this executor with the in-file path.
export function executeBatchTranslucent(
  commands: CesiumAnyDrawCommand[],
  count: number,
  scene: CesiumScene,
  context: WebGPUContext,
  passState: CesiumPassState,
): void {
  for (let i = 0; i < count; i++) {
    const cmd = commands[i];
    if (!cmd) {
      continue;
    }
    // `WebGPUGlobeTranslucencyState.update*()` populates
    // `_webgpuTranslucencyDerived[0..N-1]` with one derived
    // descriptor per pass (front-faces, back-faces, depth-only, etc.).
    // Iterate the full count because globe translucency commonly needs several
    // derived passes. Omitting any entry loses its blend or depth contribution.
    if (cmd._webgpuTranslucencyDerived) {
      const derivedCount =
        cmd._webgpuTranslucencyDerivedCount ??
        cmd._webgpuTranslucencyDerived.length ??
        0;
      if (derivedCount === 0) {
        executeWebGPUCommand(cmd, scene, context, passState);
        continue;
      }
      const saved = {
        blend: cmd._blendEnabled,
        depthWrite: cmd._depthWriteEnabled,
        cullMode: cmd._cullMode,
      };
      try {
        for (let d = 0; d < derivedCount; d++) {
          const derived = cmd._webgpuTranslucencyDerived[d];
          if (!derived) {
            continue;
          }
          cmd._blendEnabled = derived.blendEnabled ?? saved.blend;
          cmd._depthWriteEnabled =
            derived.depthWriteEnabled ?? saved.depthWrite;
          cmd._cullMode = derived.cullMode ?? saved.cullMode;
          executeWebGPUCommand(cmd, scene, context, passState);
        }
      } finally {
        cmd._blendEnabled = saved.blend;
        cmd._depthWriteEnabled = saved.depthWrite;
        cmd._cullMode = saved.cullMode;
      }
    } else {
      executeWebGPUCommand(cmd, scene, context, passState);
    }
  }
}

// Debug capture returned by `getGpuSortConsumeSnapshot()` for the
// acceptance probe. Only populated under the debug pragma.
interface GpuSortDebugCapture {
  validCount: number;
  originalCount: number;
  sortMode: number;
  cameraPosition: { x: number; y: number; z: number };
  distanceSquared: number[];
  renderLayers: number[];
  sortPriorities: number[];
  materialSortIds: number[];
  sortedCompactedIndices: number[];
  compactedToOriginal: number[];
  skipped: number[];
  appliedOrderLength: number;
  consumeEnabled: boolean;
}

// An opaque tag travels through the dispatcher's readback ring so the decoded
// compacted sorted indices
// stay paired with the exact compaction map from the dispatch that
// produced them, even though the ring surfaces the decode 1-2 frames
// later. `debug` is populated only under the debug pragma.
interface GpuSortReadbackTag {
  validCount: number;
  originalCount: number;
  compactedToOriginal: Uint32Array;
  skipped: number[];
  debug?: GpuSortDebugCapture;
}

interface UnsafePathStatus {
  requested: boolean;
  capable: boolean;
  active: boolean;
  fallbackReason: string | null;
}

interface ModeUnsafePathStatus<Mode extends string> extends UnsafePathStatus {
  requestedMode: Mode;
}

export { _getWarnedCommands, executeWebGPUCommand, executeBatchDepthOnly };
export type {
  GpuSortDebugCapture,
  GpuSortReadbackTag,
  UnsafePathStatus,
  ModeUnsafePathStatus,
};
