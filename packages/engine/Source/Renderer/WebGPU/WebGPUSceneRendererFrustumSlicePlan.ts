/**
 * Per-frustum slice evaluation and initial-pass clear helpers for
 * `WebGPUSceneRendererFrustumLoop`.
 *
 * @module WebGPUSceneRendererFrustumSlicePlan
 */

import Pass from "../../Renderer/Pass.js";

const POST_CLEAR_PASSES = [
  Pass.CESIUM_3D_TILE,
  Pass.CESIUM_3D_TILE_CLASSIFICATION,
  Pass.CESIUM_3D_TILE_CLASSIFICATION_IGNORE_SHOW,
  Pass.CESIUM_3D_TILE_EDGES,
  Pass.VOXELS,
  Pass.OPAQUE,
  Pass.CESIUM_3D_TILE_EDGES_DIRECT,
  Pass.GAUSSIAN_SPLATS,
  Pass.TRANSLUCENT,
];

/** Returns true when a frustum has any command scheduled after clearGlobeDepth. */
export function frustumHasPostClearCommands(
  frustumCommands: CesiumFrustumCommands,
): boolean {
  const idx = frustumCommands.indices;
  for (let p = 0; p < POST_CLEAR_PASSES.length; p++) {
    if ((idx[POST_CLEAR_PASSES[p]] ?? 0) > 0) {
      return true;
    }
  }
  return false;
}

/** Returns true when a frustum has any command scheduled after Pass.GLOBE. */
export function frustumHasPostGlobeCommands(
  frustumCommands: CesiumFrustumCommands,
): boolean {
  return (
    (frustumCommands.indices[Pass.TERRAIN_CLASSIFICATION] ?? 0) > 0 ||
    frustumHasPostClearCommands(frustumCommands)
  );
}

/** Returns true when a frustum has any command scheduled after Pass.OPAQUE ocean draws. */
export function frustumHasPostOceanCommands(
  frustumCommands: CesiumFrustumCommands,
  needsUnderwaterComposite: boolean,
): boolean {
  if (needsUnderwaterComposite) {
    return true;
  }
  const idx = frustumCommands.indices;
  return (
    (idx[Pass.CESIUM_3D_TILE_EDGES_DIRECT] ?? 0) > 0 ||
    (idx[Pass.GAUSSIAN_SPLATS] ?? 0) > 0 ||
    (idx[Pass.TRANSLUCENT] ?? 0) > 0
  );
}

/** Evaluates whether a frustum slice has work to run and needs pass resume. */
export function evaluateFrustumSlice(
  frustumCommands: CesiumFrustumCommands,
  scene: CesiumScene,
  picking: boolean,
  i: number,
  numFrustums: number,
): {
  globeCount: number;
  hasTerrainClassification: boolean;
  hasPostClearCommands: boolean;
  hasPostGlobe: boolean;
  hasPostOceanCommands: boolean;
  needsUnderwaterComposite: boolean;
  skip: boolean;
} {
  const globeCount: number = frustumCommands.indices[Pass.GLOBE] ?? 0;
  const hasTerrainClassification =
    (frustumCommands.indices[Pass.TERRAIN_CLASSIFICATION] ?? 0) > 0;
  const hasPostClearCommands = frustumHasPostClearCommands(frustumCommands);
  const hasPostGlobe = hasTerrainClassification || hasPostClearCommands;
  const camHeight =
    (
      scene.camera as unknown as {
        positionCartographic?: { height?: number };
      }
    )?.positionCartographic?.height ?? 1;
  const needsUnderwaterComposite =
    !picking && i === numFrustums - 1 && camHeight < 0;
  const hasPostOceanCommands = frustumHasPostOceanCommands(
    frustumCommands,
    needsUnderwaterComposite,
  );
  const skip =
    i > 0 && globeCount === 0 && !hasPostGlobe && !needsUnderwaterComposite;
  return {
    globeCount,
    hasTerrainClassification,
    hasPostClearCommands,
    hasPostGlobe,
    hasPostOceanCommands,
    needsUnderwaterComposite,
    skip,
  };
}

/** Returns true when the initial scene-framebuffer open already cleared depth. */
export function isInitialScenePassCleared(
  i: number,
  usePostProcess: boolean,
  hasSceneColorTarget: boolean,
  sceneFbLoad: boolean,
  hasActivePass: boolean,
): boolean {
  return (
    i === 0 &&
    usePostProcess &&
    hasSceneColorTarget &&
    !sceneFbLoad &&
    hasActivePass
  );
}
