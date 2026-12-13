/**
 * Type declarations for Matrix3.js.
 */
import type Cartesian3 from "./Cartesian3.js";

declare class Matrix3 {
  0: number;
  1: number;
  2: number;
  3: number;
  4: number;
  5: number;
  6: number;
  7: number;
  8: number;
  readonly length: 9;
  [index: number]: number;

  constructor(
    column0Row0?: number,
    column1Row0?: number,
    column2Row0?: number,
    column0Row1?: number,
    column1Row1?: number,
    column2Row1?: number,
    column0Row2?: number,
    column1Row2?: number,
    column2Row2?: number,
  );

  clone(result?: Matrix3): Matrix3;
  equals(right?: Matrix3 | null): boolean;
  equalsEpsilon(right: Matrix3 | null | undefined, epsilon: number): boolean;
  toString(): string;

  static readonly packedLength: 9;
  static readonly IDENTITY: Readonly<Matrix3>;
  static readonly ZERO: Readonly<Matrix3>;
  static readonly COLUMN0ROW0: 0;
  static readonly COLUMN0ROW1: 1;
  static readonly COLUMN0ROW2: 2;
  static readonly COLUMN1ROW0: 3;
  static readonly COLUMN1ROW1: 4;
  static readonly COLUMN1ROW2: 5;
  static readonly COLUMN2ROW0: 6;
  static readonly COLUMN2ROW1: 7;
  static readonly COLUMN2ROW2: 8;

  static pack(
    value: Matrix3,
    array: number[],
    startingIndex?: number,
  ): number[];
  static unpack(
    array: ArrayLike<number>,
    startingIndex?: number,
    result?: Matrix3,
  ): Matrix3;
  static fromArray: typeof Matrix3.unpack;
  static packArray(array: Matrix3[], result?: number[]): number[];
  static unpackArray(array: ArrayLike<number>, result?: Matrix3[]): Matrix3[];
  static clone(
    matrix: Matrix3 | undefined,
    result?: Matrix3,
  ): Matrix3 | undefined;
  static fromColumnMajorArray(
    values: ArrayLike<number>,
    result?: Matrix3,
  ): Matrix3;
  static fromRowMajorArray(
    values: ArrayLike<number>,
    result?: Matrix3,
  ): Matrix3;
  static fromQuaternion(
    quaternion: { x: number; y: number; z: number; w: number },
    result?: Matrix3,
  ): Matrix3;
  static fromHeadingPitchRoll(
    headingPitchRoll: { heading: number; pitch: number; roll: number },
    result?: Matrix3,
  ): Matrix3;
  static fromScale(scale: Cartesian3, result?: Matrix3): Matrix3;
  static fromUniformScale(scale: number, result?: Matrix3): Matrix3;
  static fromCrossProduct(vector: Cartesian3, result?: Matrix3): Matrix3;
  static fromRotationX(angle: number, result?: Matrix3): Matrix3;
  static fromRotationY(angle: number, result?: Matrix3): Matrix3;
  static fromRotationZ(angle: number, result?: Matrix3): Matrix3;
  static toArray(matrix: Matrix3, result?: number[]): number[];
  static getElementIndex(column: number, row: number): number;
  static getColumn(
    matrix: Matrix3,
    index: number,
    result: Cartesian3,
  ): Cartesian3;
  static setColumn(
    matrix: Matrix3,
    index: number,
    cartesian: Cartesian3,
    result: Matrix3,
  ): Matrix3;
  static getRow(matrix: Matrix3, index: number, result: Cartesian3): Cartesian3;
  static setRow(
    matrix: Matrix3,
    index: number,
    cartesian: Cartesian3,
    result: Matrix3,
  ): Matrix3;
  static setScale(matrix: Matrix3, scale: Cartesian3, result: Matrix3): Matrix3;
  static setUniformScale(
    matrix: Matrix3,
    scale: number,
    result: Matrix3,
  ): Matrix3;
  static getScale(matrix: Matrix3, result: Cartesian3): Cartesian3;
  static getMaximumScale(matrix: Matrix3): number;
  static setRotation(
    matrix: Matrix3,
    rotation: Matrix3,
    result: Matrix3,
  ): Matrix3;
  static getRotation(matrix: Matrix3, result: Matrix3): Matrix3;
  static multiply(left: Matrix3, right: Matrix3, result: Matrix3): Matrix3;
  static add(left: Matrix3, right: Matrix3, result: Matrix3): Matrix3;
  static subtract(left: Matrix3, right: Matrix3, result: Matrix3): Matrix3;
  static multiplyByVector(
    matrix: Matrix3,
    cartesian: Cartesian3,
    result: Cartesian3,
  ): Cartesian3;
  static multiplyByScalar(
    matrix: Matrix3,
    scalar: number,
    result: Matrix3,
  ): Matrix3;
  static multiplyByScale(
    matrix: Matrix3,
    scale: Cartesian3,
    result: Matrix3,
  ): Matrix3;
  static multiplyByUniformScale(
    matrix: Matrix3,
    scale: number,
    result: Matrix3,
  ): Matrix3;
  static negate(matrix: Matrix3, result: Matrix3): Matrix3;
  static transpose(matrix: Matrix3, result: Matrix3): Matrix3;
  static computeEigenDecomposition(
    matrix: Matrix3,
    result?: { unitary: Matrix3; diagonal: Matrix3 },
  ): { unitary: Matrix3; diagonal: Matrix3 };
  static abs(matrix: Matrix3, result: Matrix3): Matrix3;
  static determinant(matrix: Matrix3): number;
  static inverse(matrix: Matrix3, result: Matrix3): Matrix3;
  static inverseTranspose(matrix: Matrix3, result: Matrix3): Matrix3;
  static equals(left?: Matrix3 | null, right?: Matrix3 | null): boolean;
  static equalsEpsilon(
    left: Matrix3 | null | undefined,
    right: Matrix3 | null | undefined,
    epsilon: number,
  ): boolean;
  static frobeniusNormSquared(matrix: Matrix3): number;
}

export default Matrix3;
