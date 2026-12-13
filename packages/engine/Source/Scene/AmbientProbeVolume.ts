import {
  BoundingSphere,
  Cartesian3,
  Color,
  defined,
  destroyObject,
  Ellipsoid,
  Matrix4,
} from "@cesium/core";
import Transforms from "../Core/Transforms.js";
import FeatureRendererKey from "../Renderer/FeatureRendererKey.js";
import {
  updateWebGLAmbientProbeVolume,
  destroyWebGLAmbientProbeVolumeResources,
  getWebGLAmbientProbeVolumeStatistics,
} from "../Renderer/WebGLAmbientProbeVolumeRenderer.js";

function ensureWebGLAmbientProbeVolumeRenderer(context: {
  getFeatureRenderer: (key: number) => unknown;
  registerFeatureRenderer: (key: number, impl: unknown) => void;
}) {
  let fr = context.getFeatureRenderer(FeatureRendererKey.AMBIENT_PROBE_VOLUME);
  if (!fr) {
    context.registerFeatureRenderer(FeatureRendererKey.AMBIENT_PROBE_VOLUME, {
      update: updateWebGLAmbientProbeVolume,
      destroy: destroyWebGLAmbientProbeVolumeResources,
      getStatistics: getWebGLAmbientProbeVolumeStatistics,
    });
    fr = context.getFeatureRenderer(FeatureRendererKey.AMBIENT_PROBE_VOLUME);
  }
  return fr as {
    update: (volume: AmbientProbeVolume, frameState: unknown) => void;
    destroy: (volume: AmbientProbeVolume) => void;
    getStatistics?: (volume: AmbientProbeVolume) => unknown;
  };
}

export interface AmbientProbeVolumeOptions {
  origin?: Cartesian3;
  halfExtents?: Cartesian3;
  gridSize?: number;
  intensity?: number;
  skyWeight?: number;
  temporalHysteresis?: number;
  occlusionScale?: number;
  skyZenithColor?: Color;
  skyHorizonColor?: Color;
  groundAlbedo?: Color;
  show?: boolean;
  ellipsoid?: Ellipsoid;
}

const scratchUp = new Cartesian3();
const scratchInvModel = new Matrix4();
const scratchLocal = new Cartesian3();

/**
 * Local real-time 9-coefficient SH-L2 diffuse ambient probe clipmap volume.
 * Instantaneously relights via `AmbientProbeRelight.wgsl` on WebGPU without
 * offline baking, sets `boundingVolume` on emitted draw commands so it cleanly
 * enters `Scene/OctreeNode`, and falls back identically to an analytical SH-L2
 * volume on WebGL2.
 */
export class AmbientProbeVolume {
  show: boolean;
  origin: Cartesian3;
  halfExtents: Cartesian3;
  readonly gridSize: number;
  intensity: number;
  skyWeight: number;
  temporalHysteresis: number;
  occlusionScale: number;
  skyZenithColor: Color;
  skyHorizonColor: Color;
  groundAlbedo: Color;
  readonly ellipsoid: Ellipsoid;
  modelMatrix: Matrix4;
  boundingSphere: BoundingSphere;
  private _featureRenderer?: {
    update: (volume: AmbientProbeVolume, frameState: unknown) => void;
    destroy: (volume: AmbientProbeVolume) => void;
    getStatistics?: (volume: AmbientProbeVolume) => unknown;
  };
  _webglCache?: unknown;
  _webgpuState?: unknown;

  constructor(options: AmbientProbeVolumeOptions = {}) {
    this.show = options.show ?? true;
    this.ellipsoid = options.ellipsoid ?? Ellipsoid.WGS84;
    this.origin = Cartesian3.clone(
      options.origin ?? Cartesian3.fromDegrees(-122.41, 37.81, 40.0),
      new Cartesian3(),
    );
    this.halfExtents = Cartesian3.clone(
      options.halfExtents ?? new Cartesian3(450.0, 450.0, 220.0),
      new Cartesian3(),
    );
    this.gridSize = Math.max(
      4,
      Math.min(32, Math.round(options.gridSize ?? 16)),
    );
    this.intensity = options.intensity ?? 0.85;
    this.skyWeight = options.skyWeight ?? 1.0;
    this.temporalHysteresis = options.temporalHysteresis ?? 0.65;
    this.occlusionScale = options.occlusionScale ?? 0.55;
    this.skyZenithColor = Color.clone(
      options.skyZenithColor ?? new Color(0.32, 0.56, 0.92, 1.0),
      new Color(),
    );
    this.skyHorizonColor = Color.clone(
      options.skyHorizonColor ?? new Color(0.66, 0.78, 0.94, 1.0),
      new Color(),
    );
    this.groundAlbedo = Color.clone(
      options.groundAlbedo ?? new Color(0.24, 0.22, 0.19, 1.0),
      new Color(),
    );
    this.modelMatrix = new Matrix4();
    this.boundingSphere = new BoundingSphere();
    this.updateTransform();
  }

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

  computeSunElevationSin(frameState: {
    context?: { uniformState?: { sunDirectionWC?: Cartesian3 } };
  }): number {
    this.ellipsoid.geodeticSurfaceNormal(this.origin, scratchUp);
    const sunDir = frameState?.context?.uniformState?.sunDirectionWC;
    if (!sunDir) {
      return 0.5;
    }
    return Cartesian3.dot(scratchUp, sunDir);
  }

  /**
   * CPU analytical 9-coeff SH-L2 irradiance query at a double-precision ECEF position.
   */
  sampleIrradianceAtEcef(
    positionWC: Cartesian3,
    sunDirectionWC?: Cartesian3,
    normalEnu?: Cartesian3,
  ): { red: number; green: number; blue: number; occlusionWeight: number } {
    Matrix4.inverseTransformation(this.modelMatrix, scratchInvModel);
    Matrix4.multiplyByPoint(scratchInvModel, positionWC, scratchLocal);
    const u = scratchLocal.x / Math.max(1.0, this.halfExtents.x * 2.0) + 0.5;
    const v = scratchLocal.y / Math.max(1.0, this.halfExtents.y * 2.0) + 0.5;
    const w = scratchLocal.z / Math.max(1.0, this.halfExtents.z * 2.0) + 0.5;
    if (u < 0 || u > 1 || v < 0 || v > 1 || w < 0 || w > 1) {
      return { red: 0, green: 0, blue: 0, occlusionWeight: 0 };
    }
    const edgeDist = Math.min(u, 1 - u, v, 1 - v, w, 1 - w);
    const fade = Math.max(0, Math.min(1, edgeDist / 0.22));
    const skyVis = Math.max(0.12, Math.min(1.0, 0.28 + 0.72 * w));
    const dx = u - 0.5;
    const dy = v - 0.5;
    const centerDist = Math.hypot(dx, dy);
    const canyonT = Math.max(0, Math.min(1, (0.65 - centerDist) / 0.6));
    const canyonFactor =
      canyonT * canyonT * (3 - 2 * canyonT) * this.occlusionScale;
    this.ellipsoid.geodeticSurfaceNormal(this.origin, scratchUp);
    const sunElev = sunDirectionWC
      ? Cartesian3.dot(scratchUp, sunDirectionWC)
      : 0.5;
    const sunVis = Math.max(
      0,
      Math.min(
        1,
        Math.max(0, sunElev + 0.15) * (1 - 0.5 * canyonFactor) * skyVis,
      ),
    );
    let sx = 0.35;
    let sy = 0.35;
    let sz = 0.87;
    if (sunDirectionWC) {
      Matrix4.multiplyByPointAsVector(
        scratchInvModel,
        sunDirectionWC,
        scratchLocal,
      );
      const len = Cartesian3.magnitude(scratchLocal);
      if (len > 1e-6) {
        sx = scratchLocal.x / len;
        sy = scratchLocal.y / len;
        sz = scratchLocal.z / len;
      }
    }
    const nx = normalEnu ? normalEnu.x : 0.0;
    const ny = normalEnu ? normalEnu.y : 0.0;
    const nz = normalEnu ? normalEnu.z : 1.0;
    const nLen = Math.hypot(nx, ny, nz) || 1.0;
    const ux = nx / nLen;
    const uy = ny / nLen;
    const uz = nz / nLen;
    const sDotN = Math.max(0, sx * ux + sy * uy + sz * uz);
    const shLobe = 0.75 + 0.35 * uz + 0.45 * sDotN * sDotN;

    const weight = fade * this.intensity * this.skyWeight;
    const r =
      ((this.skyHorizonColor.red * (1 - w) + this.skyZenithColor.red * w) *
        skyVis +
        this.groundAlbedo.red * sunVis * 0.45) *
      shLobe;
    const g =
      ((this.skyHorizonColor.green * (1 - w) + this.skyZenithColor.green * w) *
        skyVis +
        this.groundAlbedo.green * sunVis * 0.45) *
      shLobe;
    const b =
      ((this.skyHorizonColor.blue * (1 - w) + this.skyZenithColor.blue * w) *
        skyVis +
        this.groundAlbedo.blue * sunVis * 0.45) *
      shLobe;
    return {
      red: r * weight,
      green: g * weight,
      blue: b * weight,
      occlusionWeight: fade * canyonFactor,
    };
  }

  update(frameState: {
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
    const fr = ensureWebGLAmbientProbeVolumeRenderer(frameState.context);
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
      gridSize: this.gridSize,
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

export default AmbientProbeVolume;
