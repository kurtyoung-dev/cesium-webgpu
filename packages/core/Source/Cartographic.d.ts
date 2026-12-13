/**
 * Type declarations for Cartographic.js.
 */
import type Cartesian3 from "./Cartesian3.js";
import type Ellipsoid from "./Ellipsoid.js";

declare class Cartographic {
  longitude: number;
  latitude: number;
  height: number;

  constructor(longitude?: number, latitude?: number, height?: number);

  clone(result?: Cartographic): Cartographic;
  equals(right?: Cartographic | null): boolean;
  equalsEpsilon(
    right: Cartographic | null | undefined,
    epsilon: number,
  ): boolean;
  toString(): string;

  static readonly ZERO: Readonly<Cartographic>;
  static fromRadians(
    longitude: number,
    latitude: number,
    height?: number,
    result?: Cartographic,
  ): Cartographic;
  static fromDegrees(
    longitude: number,
    latitude: number,
    height?: number,
    result?: Cartographic,
  ): Cartographic;
  static fromCartesian(
    cartesian: Cartesian3,
    ellipsoid?: Ellipsoid,
    result?: Cartographic,
  ): Cartographic | undefined;
  static toCartesian(
    cartographic: Cartographic,
    ellipsoid?: Ellipsoid,
    result?: Cartesian3,
  ): Cartesian3;
  static clone(
    cartographic: Cartographic | undefined,
    result?: Cartographic,
  ): Cartographic | undefined;
  static equals(
    left?: Cartographic | null,
    right?: Cartographic | null,
  ): boolean;
  static equalsEpsilon(
    left: Cartographic | null | undefined,
    right: Cartographic | null | undefined,
    epsilon: number,
  ): boolean;

  /** Cached oneOverRadii of the default ellipsoid; written by Ellipsoid.default. */
  static _ellipsoidOneOverRadii: Cartesian3;
  /** Cached oneOverRadiiSquared of the default ellipsoid; written by Ellipsoid.default. */
  static _ellipsoidOneOverRadiiSquared: Cartesian3;
  /** Cached _centerToleranceSquared of the default ellipsoid; written by Ellipsoid.default. */
  static _ellipsoidCenterToleranceSquared: number;
}

export default Cartographic;
