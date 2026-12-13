/**
 * Per-frustum depth copy demand helper for `WebGPUSceneRendererFrustumLoop`.
 *
 * Skips redundant mid-frustum full-screen globe-depth pack copies on multi-frustum
 * slices that contain no depth consumers (`TERRAIN_CLASSIFICATION`,
 * `CESIUM_3D_TILE_CLASSIFICATION`, `OPAQUE`, `TRANSLUCENT`, `GAUSSIAN_SPLATS`,
 * `oceanReadsGlobePassDepth`, or `retainTarget`), while always packing depth on
 * the final frustum slice so downstream post-processing / pick-depth readers
 * observe complete scene globe depth.
 *
 * @module WebGPUSceneRendererFrustumDepthHelpers
 */

import Pass from "../../Renderer/Pass.js";
import type { WebGPUContext } from "./WebGPUContext.js";
import { getPackedGlobeDepthFormat } from "./WebGPUDepthConfig.js";
import type { WebGPUGlobeDepth } from "./WebGPUGlobeDepth.js";
import { accumulateOceanRefractionDepth } from "./WebGPUOceanDrawUniforms.js";
import type { WebGPUSceneFramebuffer } from "./WebGPUSceneFramebuffer.js";
import type { WebGPURenderFrameConfig } from "./WebGPUSceneRenderer.js";
import { ensureTranslucentTileClassification } from "./WebGPUSceneRendererEnsureResources.js";
import type { WebGPUTranslucentTileClassification } from "./WebGPUTranslucentTileClassification.js";

/**
 * Returns true when this frustum slice requires an immediate
 * `executeCopyDepth` into the shared globe-depth pack target after `Pass.GLOBE`.
 * Without `pruneWork` (the context option `pruneFrustumSliceWork`) the copy
 * runs after every slice's globe pass.
 */
export function shouldCopyFrustumGlobeDepth(
  frustumCommands: CesiumFrustumCommands,
  frustumIterIndex: number,
  numFrustums: number,
  options: {
    hasTerrainClassification: boolean;
    oceanReadsGlobePassDepth: boolean;
    retainTarget: unknown;
    hasLaterGlobeFrustum?: boolean;
    pruneWork?: boolean;
  },
): boolean {
  if (options.pruneWork !== true) {
    return true;
  }
  if (
    frustumIterIndex >= numFrustums - 1 ||
    options.hasLaterGlobeFrustum === false
  ) {
    return true;
  }
  if (
    options.oceanReadsGlobePassDepth ||
    options.retainTarget ||
    options.hasTerrainClassification
  ) {
    return true;
  }
  const idx = frustumCommands.indices;
  return (
    (idx[Pass.CESIUM_3D_TILE_CLASSIFICATION] ?? 0) > 0 ||
    (idx[Pass.CESIUM_3D_TILE_CLASSIFICATION_IGNORE_SHOW] ?? 0) > 0 ||
    (idx[Pass.OPAQUE] ?? 0) > 0 ||
    (idx[Pass.GAUSSIAN_SPLATS] ?? 0) > 0 ||
    (idx[Pass.TRANSLUCENT] ?? 0) > 0
  );
}

/**
 * Runs lazy allocation + depth packing for translucent 3D Tile classification
 * only when a non-pick frustum carries `Pass.CESIUM_3D_TILE_CLASSIFICATION`
 * commands (and at least one translucent draw flagged `depthForTranslucentClassification`
 * when the classifier hasn't been initialized yet).
 */
export function captureTranslucentTileClassificationDepth(
  host: {
    _translucentTileClassification: WebGPUTranslucentTileClassification | null;
    _sceneFramebuffer: WebGPUSceneFramebuffer | null;
    _resumeScenePass(context: WebGPUContext): void;
  },
  config: WebGPURenderFrameConfig,
  frustumCommands: CesiumFrustumCommands,
  picking: boolean,
): void {
  const { context } = config;
  const has3DTileClassification =
    (frustumCommands.indices[Pass.CESIUM_3D_TILE_CLASSIFICATION] ?? 0) > 0;
  if (
    picking ||
    !has3DTileClassification ||
    !host._sceneFramebuffer?.colorTarget
  ) {
    return;
  }
  const translucentCmds = frustumCommands.commands[Pass.TRANSLUCENT];
  const translucentCount =
    (frustumCommands.indices[Pass.TRANSLUCENT] ?? 0) >>> 0;
  let flaggedCommandsPresent = false;
  for (let ti = 0; ti < translucentCount; ++ti) {
    const cmd = translucentCmds[ti] as unknown as
      { depthForTranslucentClassification?: boolean } | undefined;
    if (cmd?.depthForTranslucentClassification === true) {
      flaggedCommandsPresent = true;
      break;
    }
  }
  const tcc =
    host._translucentTileClassification ??
    (flaggedCommandsPresent
      ? ensureTranslucentTileClassification(host, config)
      : null);
  if (!tcc || !tcc.isSupported()) {
    return;
  }
  const enc: GPUCommandEncoder | undefined = context._currentCommandEncoder;
  if (!enc) {
    return;
  }
  context.endCurrentRenderPass?.();
  const sceneDepthTex =
    host._sceneFramebuffer.colorTarget.getDepthTexture?.() ?? null;
  tcc.executeTranslucentDepthPass(enc, sceneDepthTex, flaggedCommandsPresent);
  const opaqueSampleableView =
    host._sceneFramebuffer.colorTarget.getDepthSampleableView?.() ?? null;
  tcc.executePackDepth(enc, opaqueSampleableView);
  context._packedTranslucentDepthView = tcc.packedTranslucentDepthView ?? null;
  host._resumeScenePass(context);
}

/**
 * Add the packed depth the globe-depth renderer holds right now to the depth
 * the deferred FFT ocean measures its refraction column against. In a frustum
 * that clears globe depth this runs right after the globe pass, before the
 * post-globe clear, the depth plane, the 3D Tiles update and the pre-ocean
 * repack overwrite the packed target; in a frustum that keeps globe depth it
 * runs after the pre-ocean repack. The first ocean frustum of the frame copies
 * the packed depth in whole; each nearer one writes only its texels that hold a
 * surface, so water drawn in a near frustum over a seabed that only a farther
 * frustum's tiles drew still ends its column on that seabed.
 *
 * @returns The accumulated depth's stable view, or null when there is nothing
 *   to read.
 */
export function accumulatePackedDepthForOcean(
  context: WebGPUContext,
  globeDepth: WebGPUGlobeDepth,
  encoder: GPUCommandEncoder,
  firstOfFrame: boolean,
): GPUTextureView | null {
  const source = globeDepth.globeDepthTexture;
  if (!source) {
    return null;
  }
  return accumulateOceanRefractionDepth(
    context,
    globeDepth,
    source,
    encoder,
    firstOfFrame,
  );
}

/**
 * The packed depth a deferred FFT ocean reads where the globe keeps its own sea
 * surface: one 1x1 target holding the packed no-surface value (0, 0, 0, 0),
 * which a texture holds as created (WebGPU zero-initialises every texture).
 * Keyed by device; never written after creation.
 */
interface OceanNoSurfaceDepth {
  texture: GPUTexture;
  view: GPUTextureView;
  format: GPUTextureFormat;
}
const oceanNoSurfaceDepths = new WeakMap<object, OceanNoSurfaceDepth>();

/**
 * @returns The stable view of the device's no-surface depth target, created on
 *   first use, or null when the context has no device.
 */
export function getOceanNoSurfaceDepthView(
  context: WebGPUContext,
): GPUTextureView | null {
  const device = context.device;
  if (!device) {
    return null;
  }
  const rawFormat = getPackedGlobeDepthFormat(device);
  const format: GPUTextureFormat =
    typeof rawFormat === "string" ? rawFormat : "rgba8unorm";
  let entry = oceanNoSurfaceDepths.get(device);
  if (!entry || entry.format !== format) {
    entry?.texture.destroy();
    const texture = device.createTexture({
      label: "Ocean refraction no-surface depth",
      size: [1, 1, 1],
      format,
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    entry = { texture, view: texture.createView(), format };
    oceanNoSurfaceDepths.set(device, entry);
  }
  return entry.view;
}
