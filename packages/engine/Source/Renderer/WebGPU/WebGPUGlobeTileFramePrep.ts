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

/**
 * Prepares the frame context for a tile call and returns the frame's shared
 * effects bind group.
 *
 * The once-a-frame reuse below and the per-tile fast path serve a frame only
 * while the uniform slot pool does, that is under
 * `scene.useGlobeRenderBundles` (`reuse` is not null). Without it every tile
 * prepares the frame context, asks for its effects bind group in each pass
 * and writes its uniforms as before, and this returns null.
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
  if (
    reuse === null ||
    !canReuseGlobeTileFramePrep(
      reuse,
      frameState,
      tileProvider,
      logicalCounters,
    )
  ) {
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
    if (reuse !== null) {
      rememberGlobeTileFramePrep(reuse, tileProvider);
    }
  }

  // One effects bind group for the frame's tiles, under the switch only;
  // null leaves each pass to ask for its own.
  const frameEffectsBindGroup =
    reuse === null
      ? null
      : resolveSharedGlobeFrameEffects(
          reuse,
          this,
          device,
          frameState,
          tileProvider,
          uniformState,
        );
  return frameEffectsBindGroup;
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
