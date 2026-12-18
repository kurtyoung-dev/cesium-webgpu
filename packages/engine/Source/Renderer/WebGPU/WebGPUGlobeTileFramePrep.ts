/// <reference types="@webgpu/types" />
/**
 * Steps of {@link WebGPUGlobeSurfaceRenderer.createTileCommands} that run
 * before and after its pass loop: the frame preparation, the per-tile fast
 * path of `scene.useGlobeRenderBundles`, and the tile loop's material
 * decision. The renderer calls the frame steps with itself as `this`.
 *
 * @private
 */
import type { WebGPUGlobeSurfaceRenderer } from "./WebGPUGlobeSurfaceRenderer.js";
import {
  isWebGPULogDepthActive,
  isWebGPUPickLogDepthActive,
} from "./WebGPULogDepth.js";
import {
  canReuseGlobeTileFramePrep,
  rememberGlobeTileFramePrep,
  resolveSharedGlobeFrameEffects,
  tryGlobeTileFastCommands,
  type GlobeTileFrameReuse,
} from "./WebGPUGlobeTileFastPath.js";
import { warnGlobeMaterialFallback } from "./WebGPUGlobeMaterial.js";
import type { FallbackLogContext } from "./WebGPUFallbackWarning.js";
import type {
  TileDrawDescriptor,
  WebGPUGlobeLogicalCounters,
} from "./WebGPUGlobeSurfaceTypes.js";
import { noteGlobeDepthPipeline } from "./WebGPUGlobeSurfaceOceanTiers.js";
import {
  prepareGlobeTileFrameContext,
  type GlobeTileHandle,
} from "./WebGPUGlobeTilePassBatcher.js";

/**
 * The tile loop's material decision. When the tile's pass takes the material
 * (`applies`) and the globe has one, `build` is asked for the material
 * pipeline; a material it cannot build, including one with no WGSL source, is
 * reported through `warnGlobeMaterialFallback` and the tile draws without it.
 *
 * @param context The graphics context the globe draws on.
 * @param material `globe.material`, if any.
 * @param applies Whether this pass of the tile draws the material.
 * @param build Builds or fetches the material pipeline; null when it cannot.
 * @returns What `build` returned, or null when no material applies.
 * @private
 */
export function resolveGlobeTileMaterial<
  M extends { type: string; wgslShaderSource?: string },
  R,
>(
  context: FallbackLogContext | undefined,
  material: M | undefined,
  applies: boolean,
  build: (material: M) => R | null,
): R | null {
  if (!applies || !material) {
    return null;
  }
  const built = build(material);
  if (!built) {
    warnGlobeMaterialFallback(context, material);
    return null;
  }
  return built;
}

/** The camera position a frame-reuse record's preparation was made for. */
interface PreparedCamera {
  x: number;
  y: number;
  z: number;
}

const preparedCameras = new WeakMap<GlobeTileFrameReuse, PreparedCamera>();

/**
 * The renderer's frame-reuse record for a tile call of a colour pass, else
 * null. A colour pass builds its globe commands in one synchronous loop. Pick
 * and offscreen mini-frames (picks, ray and height queries) share its frame
 * number but may use another camera and depth encoding, so their tiles prepare
 * for themselves and the record forgets its preparation. With no record
 * nothing is reused.
 */
function selectColourPassFrameReuse(
  frameReuse: GlobeTileFrameReuse | undefined,
  frameState: CesiumFrameState,
): GlobeTileFrameReuse | null {
  if (frameReuse === undefined) {
    return null;
  }
  if (frameState.passes?.render === true) {
    return frameReuse;
  }
  frameReuse.preparedFrameNumber = -1;
  frameReuse.effectsBindGroup = null;
  return null;
}

/**
 * Whether the call's camera position is the one the record's preparation was
 * made for. A new position is recorded and drops the shared effects bind
 * group: one frame can build globe commands for two cameras (the halves of a
 * wrapped 2D view), and the effects bind group and the ocean tier depend on
 * the eye.
 */
function holdsPreparedCamera(
  frameReuse: GlobeTileFrameReuse,
  uniformState: CesiumUniformState,
): boolean {
  const position = uniformState.cameraPosition;
  const x = position?.x ?? 0;
  const y = position?.y ?? 0;
  const z = position?.z ?? 0;
  const prepared = preparedCameras.get(frameReuse);
  if (
    prepared !== undefined &&
    prepared.x === x &&
    prepared.y === y &&
    prepared.z === z
  ) {
    return true;
  }
  if (prepared === undefined) {
    preparedCameras.set(frameReuse, { x, y, z });
  } else {
    prepared.x = x;
    prepared.y = y;
    prepared.z = z;
  }
  frameReuse.effectsBindGroup = null;
  return false;
}

/**
 * Prepares the frame context for a tile call and returns the frame's shared
 * effects bind group, or null when each pass of the tile asks for its own.
 *
 * The first tile call of a globe loop prepares the frame, and later calls
 * reuse that preparation while its key holds: the frame number, context, tile
 * provider, pick state, enhanced-ocean and toroidal-clipmap state, and the
 * camera position. `reuse` is the record of `scene.useGlobeRenderBundles`,
 * which serves every pass that builds globe commands. Without it only a colour
 * pass reuses, through the renderer's own record. With logical counters
 * attached, each call that skips the preparation adds one to
 * `framePrepReuses`.
 */
export function prepareGlobeTileFrame(
  this: WebGPUGlobeSurfaceRenderer,
  device: GPUDevice,
  frameState: CesiumFrameState,
  tileProvider: CesiumGlobeTileProvider,
  uniformState: CesiumUniformState,
  logicalCounters: WebGPUGlobeLogicalCounters | null,
  reuse: GlobeTileFrameReuse | null,
): GPUBindGroup | null {
  const frameReuse =
    reuse ?? selectColourPassFrameReuse(this._frameReuse, frameState);
  // Both checks run on every call: the first keys the record for this call and
  // the second records its camera.
  const keyHolds =
    frameReuse !== null &&
    canReuseGlobeTileFramePrep(
      frameReuse,
      frameState,
      tileProvider,
      logicalCounters,
    );
  const cameraHolds =
    frameReuse !== null && holdsPreparedCamera(frameReuse, uniformState);
  if (!keyHolds || !cameraHolds) {
    const prevFmtGen = this._scenePipelineFormatGeneration;
    prepareGlobeTileFrameContext.call(this, device, frameState);
    if (this._scenePipelineFormatGeneration !== prevFmtGen) {
      this._pipelineFastVersion++;
    }
    this._logDepthEnabled = isWebGPULogDepthActive(
      frameState.context,
      frameState,
    );
    this._pickLogDepthEnabled = isWebGPUPickLogDepthActive(
      frameState.context,
      frameState,
    );
    this._tickOceanTier(tileProvider, frameState, uniformState);
    if (frameReuse !== null) {
      rememberGlobeTileFramePrep(frameReuse, tileProvider);
    }
  } else {
    if (logicalCounters) {
      logicalCounters.framePrepReuses =
        (logicalCounters.framePrepReuses ?? 0) + 1;
    }
    // A tile built earlier in the loop can start the ocean fade, which asks
    // for the next frame; the full preparation's tick would ask here.
    this._oceanTier.requestFrame(
      (frameState as { afterRender?: Array<() => boolean> } | null | undefined)
        ?.afterRender,
    );
  }

  // One effects bind group for the loop's tiles while a record serves; null
  // leaves each pass to ask for its own.
  return frameReuse === null
    ? null
    : resolveSharedGlobeFrameEffects(
        frameReuse,
        this,
        device,
        frameState,
        tileProvider,
        uniformState,
      );
}

/**
 * The tile's commands from the fast path, or null when it has none and the
 * pass loop runs. Asked only under the switch, with the frame's shared effects
 * bind group.
 */
export function tryGlobeTileFrameFastPath(
  this: WebGPUGlobeSurfaceRenderer,
  reuse: GlobeTileFrameReuse | null,
  frameEffectsBindGroup: GPUBindGroup | null,
  device: GPUDevice,
  tile: GlobeTileHandle,
  surfaceTile: CesiumGlobeSurfaceTile,
  tileProvider: CesiumGlobeTileProvider,
  frameState: CesiumFrameState,
  uniformState: CesiumUniformState,
): TileDrawDescriptor[] | null {
  if (reuse !== null && frameEffectsBindGroup !== null) {
    const cachedCommands = tryGlobeTileFastCommands(
      reuse,
      this,
      device,
      tile,
      surfaceTile,
      tileProvider,
      frameState,
      uniformState,
      frameEffectsBindGroup,
    );
    if (cachedCommands !== null) {
      if (this._enhancedOceanEnabled && cachedCommands.length > 0) {
        noteGlobeDepthPipeline(frameState, cachedCommands[0].pipeline);
      }
      return cachedCommands;
    }
  }
  return null;
}
