import type {
  Cartesian2,
  Cartesian3,
  ClipSpaceConventionRecord,
  Color,
  Matrix4,
} from "@cesium/core";
/**
 * Type declarations for UniformState.js.
 *
 * Co-located `.d.ts` overrides TypeScript's inference from the JS source.
 * UniformState aggregates the scene's view/projection/lighting state for
 * the shader pipeline. This declaration exposes the subset actually read
 * by the WebGPU renderer — matching the `CesiumUniformState` ambient
 * interface so `new UniformState()` is assignable without casts.
 *
 * `Cesium*` types come from `WebGPU/cesium-js-types.d.ts`.
 */

declare class UniformState {
  constructor(clipSpaceConvention?: ClipSpaceConventionRecord);

  // ─── Mutable fields ──────────────────────────────────────────────────
  viewport: CesiumBoundingRectangle;
  model: Matrix4;
  globeDepthTexture: CesiumOpaqueTexture | undefined;

  // ─── Read-only derived state ────────────────────────────────────────
  readonly frameState: CesiumFrameState | undefined;
  readonly view: Matrix4;
  readonly inverseView: Matrix4;
  readonly projection: Matrix4;
  readonly inverseProjection: Matrix4;
  readonly viewProjection: Matrix4;
  readonly inverseViewProjection: Matrix4;
  /** Projection × rotation-only view for camera-relative/RTE reprojection. */
  readonly viewProjectionRelativeToEye: Matrix4;
  /**
   * Active View's last submitted `viewProjection`, loaded before the current
   * camera is prepared — see `UniformState.update()`. Consumed by the TAA /
   * motion-vector path (DP-H41, Batch 27).
   */
  readonly previousViewProjection: Matrix4;
  /** Last frame's model-independent relative-to-eye view-projection. */
  readonly previousViewProjectionRelativeToEye: Matrix4;
  /** Whether the active View's previous presented camera state is compatible. */
  readonly temporalHistoryValid: boolean;
  readonly modelView: Matrix4;
  readonly inverseModelView: Matrix4;
  readonly modelViewProjection: Matrix4;
  readonly modelViewProjectionRelativeToEye: Matrix4;
  readonly modelViewRelativeToEye: Matrix4;
  readonly normal: Matrix4;

  readonly encodedCameraPositionMCHigh: Cartesian3;
  readonly encodedCameraPositionMCLow: Cartesian3;
  readonly cameraPosition: Cartesian3;
  /** Previous frame's world-space camera position for CPU-f64 deltas. */
  readonly previousCameraPosition: Cartesian3;

  readonly sunDirectionEC: Cartesian3;
  readonly sunDirectionWC: Cartesian3;
  readonly sunPositionWC: Cartesian3;
  readonly moonDirectionWC: Cartesian3;
  readonly moonDirectionEC: Cartesian3;
  readonly lightDirectionEC: Cartesian3;
  readonly lightDirectionWC: Cartesian3;
  readonly lightColor: Cartesian3;
  readonly lightColorHdr: Cartesian3;

  readonly eyeHeight: number;
  /**
   * `czm_eyeCartographic` — the eye's geodetic longitude (x) and latitude (y)
   * in radians and height (z) in metres. `.z` IS `eyeHeight`, assigned from
   * the same `positionCartographic.height`, on the branch where the camera has
   * a cartographic position; on the other branch this keeps the previous
   * frame's value while `eyeHeight` becomes `-ellipsoid.maximumRadius`.
   */
  readonly eyeCartographic: Cartesian3;
  /**
   * `czm_eyeEllipsoidCurvature` — (prime-vertical, meridional) curvature of
   * the ellipsoid below the camera. Not refreshed for an ellipsoid that is not
   * one of revolution.
   */
  readonly eyeEllipsoidCurvature: Cartesian2;
  /**
   * `czm_eyeToEnu` — rotation from eye coordinates to the east-north-up frame
   * centred on the ellipsoid below the camera.
   */
  readonly eyeToEnu: CesiumMatrix3;
  readonly fogDensity: number | undefined;
  readonly fogVisualDensityScalar: number | undefined;
  readonly fogMinimumBrightness: number | undefined;
  readonly currentFrustum: Cartesian2;
  readonly entireFrustum: Cartesian2;
  /**
   * `1 / log2((far - near) + 1)` for the current frustum — the per-frustum
   * log-depth factor (`czm_oneOverLog2FarDepthFromNearPlusOne`). Consumed by
   * the renderer-wide log-depth producers.
   */
  readonly oneOverLog2FarDepthFromNearPlusOne: number;
  readonly pixelRatio: number;
  readonly pass: number | undefined;
  readonly backgroundColor: Color;
  readonly splitPosition: number;
  readonly orthographicIn3D: boolean;

  readonly _context: CesiumGraphicsContext;
  readonly clipSpaceConvention: import("../Core/ClipSpaceConvention.js").ClipSpaceConventionRecord;

  // ─── Updaters called by the renderer each frame ─────────────────────
  update(frameState: CesiumFrameState): void;
  updateCamera(camera: CesiumCamera): void;
  updateFrustum(frustum: { near: number; far: number }): void;
  updatePass(pass: number): void;
  setClipSpaceConvention(
    clipSpaceConvention: import("../Core/ClipSpaceConvention.js").ClipSpaceConventionRecord,
  ): void;
}

export default UniformState;
