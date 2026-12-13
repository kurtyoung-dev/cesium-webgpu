import {
  BoundingSphere,
  Cartesian3,
  Color,
  defined,
  destroyObject,
  Ellipsoid,
  JulianDate,
  Matrix4,
} from "@cesium/core";
import Transforms from "../Core/Transforms.js";
import FeatureRendererKey from "../Renderer/FeatureRendererKey.js";
import {
  updateWebGLVolumetricPlume,
  destroyWebGLVolumetricPlumeResources,
  getWebGLVolumetricPlumeStatistics,
} from "../Renderer/WebGLVolumetricPlumeRenderer.js";

function ensureWebGLVolumetricPlumeRenderer(context: {
  getFeatureRenderer: (key: number) => unknown;
  registerFeatureRenderer: (key: number, impl: unknown) => void;
}) {
  let fr = context.getFeatureRenderer(FeatureRendererKey.VOLUMETRIC_PLUME);
  if (!fr) {
    context.registerFeatureRenderer(FeatureRendererKey.VOLUMETRIC_PLUME, {
      update: updateWebGLVolumetricPlume,
      destroy: destroyWebGLVolumetricPlumeResources,
      getStatistics: getWebGLVolumetricPlumeStatistics,
    });
    fr = context.getFeatureRenderer(FeatureRendererKey.VOLUMETRIC_PLUME);
  }
  return fr as {
    update: (primitive: VolumetricPlumePrimitive, frameState: unknown) => void;
    destroy: (primitive: VolumetricPlumePrimitive) => void;
    getStatistics?: (primitive: VolumetricPlumePrimitive) => unknown;
  };
}

export interface VolumetricPlumePrimitiveOptions {
  origin?: Cartesian3;
  halfExtents?: Cartesian3;
  gridDimensions?: readonly [number, number, number];
  buoyancy?: number;
  dissipation?: number;
  windVelocity?: Cartesian3;
  vorticityStrength?: number;
  emissionRate?: number;
  opticalDensity?: number;
  heatEmissionScale?: number;
  albedoColor?: Color;
  opacity?: number;
  asymmetryG?: number;
  sourceNormalized?: Cartesian3;
  sourceRadiusNormalized?: number;
  show?: boolean;
  ellipsoid?: Ellipsoid;
}

/**
 * Real-time 3D Eulerian buoyancy/vorticity smoke, jet exhaust, and wildfire
 * volumetric plume primitive anchored in double-precision ECEF coordinates.
 * Renders identically across WebGPU (3D compute simulation + raymarch) and
 * WebGL2 (analytical RTE volumetric raymarch fallback) through the
 * backend-agnostic feature-renderer registry.
 */
export class VolumetricPlumePrimitive {
  show: boolean;
  origin: Cartesian3;
  halfExtents: Cartesian3;
  readonly gridDimensions: readonly [number, number, number];
  buoyancy: number;
  dissipation: number;
  windVelocity: Cartesian3;
  vorticityStrength: number;
  emissionRate: number;
  opticalDensity: number;
  heatEmissionScale: number;
  albedoColor: Color;
  opacity: number;
  asymmetryG: number;
  sourceNormalized: Cartesian3;
  sourceRadiusNormalized: number;
  readonly ellipsoid: Ellipsoid;
  modelMatrix: Matrix4;
  boundingSphere: BoundingSphere;
  _elapsedSeconds = 0;
  _lastDtSeconds = 1 / 60;
  private _lastTime?: JulianDate;
  private _featureRenderer?: {
    update: (primitive: VolumetricPlumePrimitive, frameState: unknown) => void;
    destroy: (primitive: VolumetricPlumePrimitive) => void;
    getStatistics?: (primitive: VolumetricPlumePrimitive) => unknown;
  };
  _webglCache?: unknown;
  _webgpuState?: unknown;

  constructor(options: VolumetricPlumePrimitiveOptions = {}) {
    this.show = options.show ?? true;
    this.ellipsoid = options.ellipsoid ?? Ellipsoid.WGS84;
    this.origin = Cartesian3.clone(
      options.origin ?? Cartesian3.fromDegrees(-122.41, 37.81, 25.0),
      new Cartesian3(),
    );
    this.halfExtents = Cartesian3.clone(
      options.halfExtents ?? new Cartesian3(180.0, 180.0, 320.0),
      new Cartesian3(),
    );
    const g = options.gridDimensions ?? [48, 48, 64];
    this.gridDimensions = [
      Math.max(8, Math.round(g[0])),
      Math.max(8, Math.round(g[1])),
      Math.max(8, Math.round(g[2])),
    ];
    this.buoyancy = options.buoyancy ?? 0.42;
    this.dissipation = options.dissipation ?? 0.982;
    this.windVelocity = Cartesian3.clone(
      options.windVelocity ?? new Cartesian3(0.35, 0.12, 0.04),
      new Cartesian3(),
    );
    this.vorticityStrength = options.vorticityStrength ?? 0.65;
    this.emissionRate = options.emissionRate ?? 1.15;
    this.opticalDensity = options.opticalDensity ?? 1.65;
    this.heatEmissionScale = options.heatEmissionScale ?? 1.2;
    this.albedoColor = Color.clone(
      options.albedoColor ?? new Color(0.86, 0.88, 0.92, 1.0),
      new Color(),
    );
    this.opacity = options.opacity ?? 0.86;
    this.asymmetryG = options.asymmetryG ?? 0.48;
    this.sourceNormalized = Cartesian3.clone(
      options.sourceNormalized ?? new Cartesian3(0.5, 0.5, 0.1),
      new Cartesian3(),
    );
    this.sourceRadiusNormalized = options.sourceRadiusNormalized ?? 0.14;
    this.modelMatrix = new Matrix4();
    this.boundingSphere = new BoundingSphere();
    this.updateTransform();
  }

  /**
   * Recomputes the local ENU model matrix and bounding sphere from `origin`
   * and `halfExtents`.
   */
  updateTransform(): void {
    Transforms.eastNorthUpToFixedFrame(
      this.origin,
      this.ellipsoid,
      this.modelMatrix,
    );
    this.boundingSphere = new BoundingSphere(
      Cartesian3.clone(this.origin),
      Cartesian3.magnitude(this.halfExtents),
    );
  }

  update(frameState: {
    time?: JulianDate;
    passes?: { render?: boolean };
    context?: {
      getFeatureRenderer: (key: number) => unknown;
      registerFeatureRenderer: (key: number, impl: unknown) => void;
    };
  }): void {
    if (!this.show || !frameState?.passes?.render || !frameState.context) {
      return;
    }
    this.updateTransform();
    if (defined(frameState.time)) {
      if (defined(this._lastTime)) {
        const dt = JulianDate.secondsDifference(
          frameState.time,
          this._lastTime,
        );
        this._lastDtSeconds = Math.max(0.0, Math.min(0.05, Math.abs(dt)));
      }
      this._lastTime = JulianDate.clone(frameState.time, this._lastTime);
      this._elapsedSeconds += this._lastDtSeconds;
    } else {
      this._elapsedSeconds += this._lastDtSeconds;
    }

    const fr = ensureWebGLVolumetricPlumeRenderer(frameState.context);
    this._featureRenderer = fr;
    fr.update(this, frameState);
  }

  getStatistics(): unknown {
    if (
      this._featureRenderer &&
      typeof this._featureRenderer.getStatistics === "function"
    ) {
      return this._featureRenderer.getStatistics(this);
    }
    return {
      backend: "uninitialized",
      gridDimensions: this.gridDimensions,
      elapsedSeconds: this._elapsedSeconds,
    };
  }

  isDestroyed(): boolean {
    return false;
  }

  destroy(): void {
    if (defined(this._featureRenderer)) {
      this._featureRenderer.destroy(this);
      this._featureRenderer = undefined;
    }
    destroyObject(this);
  }
}

export default VolumetricPlumePrimitive;
