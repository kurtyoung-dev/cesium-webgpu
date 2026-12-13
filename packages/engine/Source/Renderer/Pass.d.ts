/**
 * Type declarations for Pass.js.
 */
type Pass = number;
declare const Pass: {
  readonly ENVIRONMENT: 0;
  readonly COMPUTE: 1;
  readonly GLOBE: 2;
  readonly TERRAIN_CLASSIFICATION: 3;
  readonly CESIUM_3D_TILE_EDGES: 4;
  readonly CESIUM_3D_TILE_PLANAR_FILL_ID: 5;
  readonly CESIUM_3D_TILE: 6;
  readonly CESIUM_3D_TILE_CLASSIFICATION: 7;
  readonly CESIUM_3D_TILE_CLASSIFICATION_IGNORE_SHOW: 8;
  readonly OPAQUE: 9;
  readonly TRANSLUCENT: 10;
  readonly VOXELS: 11;
  readonly GAUSSIAN_SPLATS: 12;
  readonly CESIUM_3D_TILE_EDGES_DIRECT: 13;
  readonly OVERLAY: 14;
  readonly NUMBER_OF_PASSES: 15;
};

export type PassId = (typeof Pass)[keyof typeof Pass];
export default Pass;
