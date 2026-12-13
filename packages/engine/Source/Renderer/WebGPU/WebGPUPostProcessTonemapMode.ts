/**
 * The WebGPU tone-mapping operator modes, their normalisation, and the map
 * from the public `PostProcessStageCollection.tonemapper` option to a mode.
 *
 * @module WebGPUPostProcessTonemapMode
 */

/** Tonemapping operator modes */
export const TonemapMode = Object.freeze({
  REINHARD: 0,
  ACES: 1,
  FILMIC: 2,
  MODIFIED_REINHARD: 3,
  PBR_NEUTRAL: 4,
  AGX: 5,
});

export function normalizeTonemapMode(mode: number): number {
  switch (mode) {
    case TonemapMode.REINHARD:
    case TonemapMode.ACES:
    case TonemapMode.FILMIC:
    case TonemapMode.MODIFIED_REINHARD:
    case TonemapMode.PBR_NEUTRAL:
    case TonemapMode.AGX:
      return mode;
    default:
      return TonemapMode.REINHARD;
  }
}

/**
 * Maps the CesiumJS Tonemapper to the WebGPU tonemapping mode.
 *
 * CesiumJS's `Tonemapper` is a string-valued enum ("REINHARD" /
 * "MODIFIED_REINHARD" / "FILMIC" / "ACES" / "PBR_NEUTRAL" / "AGX") stored on
 * `PostProcessStageCollection._tonemapper` (the `tonemapper` getter/setter).
 *
 * The value comes from `PostProcessStageCollection._tonemapper`, with the public
 * getter as a fallback. Unknown values select `PBR_NEUTRAL`.
 */
export function mapTonemapType(
  collection: CesiumObjectWithWebGPUCache,
): number {
  const type = collection._tonemapper ?? collection.tonemapper;
  switch (type) {
    case "REINHARD":
      return TonemapMode.REINHARD;
    case "MODIFIED_REINHARD":
      return TonemapMode.MODIFIED_REINHARD;
    case "FILMIC":
      return TonemapMode.FILMIC;
    case "ACES":
      return TonemapMode.ACES;
    case "PBR_NEUTRAL":
      return TonemapMode.PBR_NEUTRAL;
    case "AGX":
      return TonemapMode.AGX;
    default:
      return TonemapMode.PBR_NEUTRAL; // CesiumJS default
  }
}
