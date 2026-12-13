/**
 * Type declarations for VoxelPrimitive.js.
 */
import type BoundingSphere from "../Core/BoundingSphere.js";
import type Cartesian3 from "../Core/Cartesian3.js";
import type Matrix4 from "../Core/Matrix4.js";

declare class VoxelPrimitive {
  readonly ready: boolean;
  readonly provider: unknown;
  readonly boundingSphere: BoundingSphere | undefined;
  readonly orientedBoundingBox: unknown;
  modelMatrix: Matrix4;
  readonly shape: unknown;
  readonly dimensions: Cartesian3;
  readonly inputDimensions: Cartesian3;
  readonly paddingBefore: Cartesian3;
  readonly paddingAfter: Cartesian3;
  readonly minimumValues: number[];
  readonly maximumValues: number[];
  show: boolean;
  disableUpdate: boolean;
  debugDraw: boolean;
  depthTest: boolean;
  nearestSampling: boolean;
  levelBlendFactor: number;
  screenSpaceError: number;
  stepSize: number;
  minBounds: Cartesian3;
  maxBounds: Cartesian3;
  minClippingBounds: Cartesian3;
  maxClippingBounds: Cartesian3;
  clippingPlanes: unknown;
  customShader: unknown;
  readonly customShaderCompilationEvent: unknown;
  readonly statistics: unknown;

  constructor(options?: Record<string, unknown>);

  update(frameState: unknown): void;
  _getPickKeyframeNode(tileIndex: number): unknown;
  _getPickReadbackIdentity(): unknown;
  isDestroyed(): boolean;
  destroy(): void;

  static DefaultCustomShader: unknown;
  static DefaultProvider: unknown;
}

export default VoxelPrimitive;
