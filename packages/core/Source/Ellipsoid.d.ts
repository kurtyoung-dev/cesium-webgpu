/**
 * Type declarations for Ellipsoid.js.
 */
import type Cartesian3 from "./Cartesian3.js";
import type Cartographic from "./Cartographic.js";

declare class Ellipsoid {
  readonly radii: Cartesian3;
  readonly radiiSquared: Cartesian3;
  readonly radiiToTheFourth: Cartesian3;
  readonly oneOverRadii: Cartesian3;
  readonly oneOverRadiiSquared: Cartesian3;
  readonly minimumRadius: number;
  readonly maximumRadius: number;
  readonly _centerToleranceSquared: number;

  constructor(x?: number, y?: number, z?: number);

  clone(result?: Ellipsoid): Ellipsoid;
  geodeticSurfaceNormalCartographic(
    cartographic: Cartographic,
    result?: Cartesian3,
  ): Cartesian3;
  geodeticSurfaceNormal(
    cartesian: Cartesian3,
    result?: Cartesian3,
  ): Cartesian3 | undefined;
  geocentricSurfaceNormal(
    cartesian: Cartesian3,
    result?: Cartesian3,
  ): Cartesian3;
  cartographicToCartesian(
    cartographic: Cartographic,
    result?: Cartesian3,
  ): Cartesian3;
  cartographicArrayToCartesianArray(
    cartographics: Cartographic[],
    result?: Cartesian3[],
  ): Cartesian3[];
  cartesianToCartographic(
    cartesian: Cartesian3,
    result?: Cartographic,
  ): Cartographic | undefined;
  cartesianArrayToCartographicArray(
    cartesians: Cartesian3[],
    result?: Cartographic[],
  ): Cartographic[];
  scaleToGeodeticSurface(
    cartesian: Cartesian3,
    result?: Cartesian3,
  ): Cartesian3 | undefined;
  scaleToGeocentricSurface(
    cartesian: Cartesian3,
    result?: Cartesian3,
  ): Cartesian3;
  transformPositionToScaledSpace(
    position: Cartesian3,
    result?: Cartesian3,
  ): Cartesian3;
  transformPositionFromScaledSpace(
    position: Cartesian3,
    result?: Cartesian3,
  ): Cartesian3;
  equals(right?: Ellipsoid | null): boolean;
  toString(): string;
  getSurfaceNormalIntersectionWithZAxis(
    position: Cartesian3,
    buffer?: number,
    result?: Cartesian3,
  ): Cartesian3 | undefined;
  getLocalCurvature(
    surfacePosition: Cartesian3,
    result?: { x: number; y: number },
  ): { x: number; y: number };
  surfaceArea(rectangle: {
    west: number;
    south: number;
    east: number;
    north: number;
  }): number;

  static readonly WGS84: Readonly<Ellipsoid>;
  static readonly UNIT_SPHERE: Readonly<Ellipsoid>;
  static readonly MOON: Readonly<Ellipsoid>;
  static readonly MARS: Readonly<Ellipsoid>;
  static readonly packedLength: number;
  static default: Ellipsoid;
  static clone(
    ellipsoid: Ellipsoid | undefined,
    result?: Ellipsoid,
  ): Ellipsoid | undefined;
  static fromCartesian3(cartesian?: Cartesian3, result?: Ellipsoid): Ellipsoid;
  static pack(
    value: Ellipsoid,
    array: number[],
    startingIndex?: number,
  ): number[];
  static unpack(
    array: ArrayLike<number>,
    startingIndex?: number,
    result?: Ellipsoid,
  ): Ellipsoid;
}

export default Ellipsoid;
