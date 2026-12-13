/**
 * Type declarations for BoundingSphere.js.
 */
import type Cartesian3 from "./Cartesian3.js";
import type Ellipsoid from "./Ellipsoid.js";
import type Matrix4 from "./Matrix4.js";

declare class BoundingSphere {
  center: Cartesian3;
  radius: number;

  constructor(center?: Cartesian3, radius?: number);

  intersectPlane(plane: { normal: Cartesian3; distance: number }): number;
  distanceSquaredTo(cartesian: Cartesian3): number;
  computePlaneDistances(
    position: Cartesian3,
    direction: Cartesian3,
    result?: { start: number; stop: number },
  ): { start: number; stop: number };
  isOccluded(occluder: {
    isBoundingSphereVisible(sphere: BoundingSphere): boolean;
  }): boolean;
  equals(right?: BoundingSphere | null): boolean;
  clone(result?: BoundingSphere): BoundingSphere;
  volume(): number;

  static readonly packedLength: 4;
  static fromPoints(
    positions?: Cartesian3[],
    result?: BoundingSphere,
  ): BoundingSphere;
  static fromRectangle2D(
    rectangle?: unknown,
    projection?: unknown,
    result?: BoundingSphere,
  ): BoundingSphere;
  static fromRectangleWithHeights2D(
    rectangle?: unknown,
    projection?: unknown,
    minimumHeight?: number,
    maximumHeight?: number,
    result?: BoundingSphere,
  ): BoundingSphere;
  static fromRectangle3D(
    rectangle?: unknown,
    ellipsoid?: Ellipsoid,
    surfaceHeight?: number,
    result?: BoundingSphere,
  ): BoundingSphere;
  static fromVertices(
    positions: ArrayLike<number>,
    center?: Cartesian3,
    stride?: number,
    result?: BoundingSphere,
  ): BoundingSphere;
  static fromEncodedCartesianVertices(
    positionsHigh: ArrayLike<number>,
    positionsLow: ArrayLike<number>,
    result?: BoundingSphere,
  ): BoundingSphere;
  static fromCornerPoints(
    corner: Cartesian3,
    oppositeCorner: Cartesian3,
    result?: BoundingSphere,
  ): BoundingSphere;
  static fromEllipsoid(
    ellipsoid: Ellipsoid,
    result?: BoundingSphere,
  ): BoundingSphere;
  static fromBoundingSpheres(
    boundingSpheres?: BoundingSphere[],
    result?: BoundingSphere,
  ): BoundingSphere;
  static fromOrientedBoundingBox(
    orientedBoundingBox: { center: Cartesian3; halfAxes: ArrayLike<number> },
    result?: BoundingSphere,
  ): BoundingSphere;
  static fromTransformation(
    transformation: Matrix4,
    result?: BoundingSphere,
  ): BoundingSphere;
  static clone(
    sphere: BoundingSphere | undefined,
    result?: BoundingSphere,
  ): BoundingSphere | undefined;
  static pack(
    value: BoundingSphere,
    array: number[],
    startingIndex?: number,
  ): number[];
  static unpack(
    array: ArrayLike<number>,
    startingIndex?: number,
    result?: BoundingSphere,
  ): BoundingSphere;
  static union(
    left: BoundingSphere,
    right: BoundingSphere,
    result?: BoundingSphere,
  ): BoundingSphere;
  static expand(
    sphere: BoundingSphere,
    point: Cartesian3,
    result?: BoundingSphere,
  ): BoundingSphere;
  static intersectPlane(
    sphere: BoundingSphere,
    plane: { normal: Cartesian3; distance: number },
  ): number;
  static transform(
    sphere: BoundingSphere,
    transform: Matrix4,
    result?: BoundingSphere,
  ): BoundingSphere;
  static distanceSquaredTo(
    sphere: BoundingSphere,
    cartesian: Cartesian3,
  ): number;
  static transformWithoutScale(
    sphere: BoundingSphere,
    transform: Matrix4,
    result?: BoundingSphere,
  ): BoundingSphere;
  static computePlaneDistances(
    sphere: BoundingSphere,
    position: Cartesian3,
    direction: Cartesian3,
    result?: { start: number; stop: number },
  ): { start: number; stop: number };
  static projectTo2D(
    sphere: BoundingSphere,
    projection?: unknown,
    result?: BoundingSphere,
  ): BoundingSphere;
  static isOccluded(
    sphere: BoundingSphere,
    occluder: { isBoundingSphereVisible(sphere: BoundingSphere): boolean },
  ): boolean;
  static equals(
    left?: BoundingSphere | null,
    right?: BoundingSphere | null,
  ): boolean;
}

export default BoundingSphere;
