// The data shapes the ellipsoidal ocean quadtree selects with and emits: the
// tide inputs it reads, the leaf node it returns, the selection options and
// the candidate node it pools while it walks the tree. EllipsoidalOceanQuadtree.ts
// re-exports the public ones under their old names.
import type { Cartesian3, Ellipsoid, JulianDate } from "@cesium/core";
import type ImplicitTileCoordinates from "./ImplicitTileCoordinates.js";
import type {
  OceanCullingVolumeLike,
  WasmTcg1AtlasLike,
} from "./WasmOceanQuadtreeBridge.ts";

export type OceanQuadtreeCornerTides = Record<
  "sw" | "se" | "nw" | "ne",
  number
>;

export interface OceanHarmonicTideModelLike {
  evaluateHeight?: (time: JulianDate, lonRad: number, latRad: number) => number;
  equilibriumHeight?: (
    time: JulianDate,
    lonRad: number,
    geocentricLatRad: number,
  ) => number;
}

export interface OceanTideAtlasGridLike extends WasmTcg1AtlasLike {
  createStation: () => { valid?: boolean };
  sampleInto: (lonDeg: number, latDeg: number, station: unknown) => void;
}

export interface EllipsoidalOceanLeafNode {
  readonly level: number;
  readonly x: number;
  readonly y: number;
  readonly mortonIndex: number;
  readonly west: number;
  readonly south: number;
  readonly east: number;
  readonly north: number;
  readonly centerLonRad: number;
  readonly centerLatRad: number;
  readonly spanLonRad: number;
  readonly spanLatRad: number;
  readonly minDistanceToCamera: number;
  readonly morphStartMeters: number;
  readonly morphEndMeters: number;
  readonly relCamLonRad: number;
  readonly relCamLatRad: number;
  readonly rootIndex: 0 | 1;
  readonly coordinates: ImplicitTileCoordinates;
  readonly anchorWC: Cartesian3;
  readonly centerHigh: Cartesian3;
  readonly centerLow: Cartesian3;
  readonly anchorRTE: Cartesian3;
  readonly cornerTides: OceanQuadtreeCornerTides;
}

export interface EllipsoidalOceanSelectionOptions {
  cameraPositionWC: Cartesian3;
  ellipsoid?: Ellipsoid;
  time?: JulianDate;
  tideModel?: OceanHarmonicTideModelLike;
  tideAtlas?: OceanTideAtlasGridLike;
  tideCallback?: (positionWC: Cartesian3, time: JulianDate) => number;
  tideEnabled?: boolean;
  tideExaggeration?: number;
  surgeHeightMeters?: number;
  verticalDatum?: string;
  geoidUndulationMeters?: number;
  verticalExaggeration?: number;
  verticalExaggerationRelativeHeight?: number;
  maxLevel?: number;
  maxLeaves?: number;
  cullingVolume?: OceanCullingVolumeLike;
  maxDistanceMeters?: number;
  sortFrontToBack?: boolean;
}

export interface CandidateNode {
  rootIndex: 0 | 1;
  level: number;
  x: number;
  y: number;
  west: number;
  south: number;
  east: number;
  north: number;
  minDist: number;
  visible: boolean;
}
