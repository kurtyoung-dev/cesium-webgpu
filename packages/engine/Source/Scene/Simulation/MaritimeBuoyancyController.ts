import { Cartesian3, Ellipsoid, Matrix3, Quaternion } from "@cesium/core";
import Transforms from "../../Core/Transforms.js";
import type {
  OceanGlobeWaterWakeSource,
  OceanVesselWakeEmitterInput,
} from "../OceanVesselWakePacker.js";

/**
 * Sea-state and wave-spectrum inputs synchronized with ocean properties + EDT coastal shelter.
 */
export interface MaritimeSeaState {
  readonly windSpeedMps?: number;
  readonly windDirectionRad?: number;
  readonly coastalShelterFactor?: number;
  readonly tideOffsetMeters?: number;
  readonly timeSeconds: number;
}

export interface MaritimeControlInputs {
  readonly engineThrottle?: number;
  readonly rudder?: number;
}

export interface MaritimePontoonForceSample {
  readonly submergedDepthM: number;
  readonly buoyancyForceN: number;
  readonly verticalDampN: number;
}

export interface MaritimeBuoyancySnapshot {
  readonly position: Cartesian3;
  readonly longitudeRad: number;
  readonly latitudeRad: number;
  readonly heaveMeters: number;
  readonly rollRad: number;
  readonly pitchRad: number;
  readonly headingRad: number;
  readonly speedMps: number;
  readonly orientation: Quaternion;
  readonly substepsExecuted: number;
  readonly wakeSource: OceanGlobeWaterWakeSource;
}

export interface MaritimeBuoyancyOptions {
  longitudeRad?: number;
  latitudeRad?: number;
  headingRad?: number;
  massKg?: number;
  lengthMeters?: number;
  beamMeters?: number;
  draftMeters?: number;
  maxThrustN?: number;
  ellipsoid?: Ellipsoid;
}

export const MARITIME_FIXED_DT = 1.0 / 120.0;
const MAX_SUBSTEPS_PER_FRAME = 16;
const WATER_DENSITY_KG_M3 = 1025.0;
const GRAVITY_M_S2 = 9.80665;

const GERSTNER_BANDS: readonly {
  k: number;
  ampScale: number;
  angleOffset: number;
}[] = [
  { k: 0.085, ampScale: 0.56, angleOffset: 0.0 },
  { k: 0.21, ampScale: 0.26, angleOffset: 0.34 },
  { k: 0.62, ampScale: 0.12, angleOffset: -0.41 },
  { k: 1.85, ampScale: 0.06, angleOffset: 0.22 },
];

/**
 * Evaluates analytical directional multi-band Gerstner surface elevation scaled by EDT coastal shelter.
 */
export function evaluateAnalyticalOceanSurfaceHeight(
  eastM: number,
  northM: number,
  sea: MaritimeSeaState,
): number {
  const wind = Math.max(0.5, sea.windSpeedMps ?? 8.5);
  const dir = sea.windDirectionRad ?? 0.4;
  const shelter = Math.max(
    0.04,
    Math.min(1.0, sea.coastalShelterFactor ?? 1.0),
  );
  const hs = 0.022 * wind * wind * shelter;
  const t = sea.timeSeconds;
  let height = sea.tideOffsetMeters ?? 0.0;
  for (const b of GERSTNER_BANDS) {
    const th = dir + b.angleOffset;
    const kx = b.k * Math.cos(th);
    const ky = b.k * Math.sin(th);
    const omega = Math.sqrt(GRAVITY_M_S2 * b.k + 7.2e-5 * b.k * b.k * b.k);
    const amp = 0.5 * hs * b.ampScale;
    height += amp * Math.sin(kx * eastM + ky * northM - omega * t);
  }
  return height;
}

/**
 * Computes single-pontoon Archimedes hydrostatic lift and vertical hydrodynamic damping.
 */
export function computeBuoyancyPontoonForces(params: {
  waterHeightM: number;
  pontoonZ: number;
  pontoonVerticalVelMps: number;
  pontoonAreaM2: number;
  pontoonHeightM: number;
}): MaritimePontoonForceSample {
  const rawSubmerged =
    params.waterHeightM - (params.pontoonZ - 0.5 * params.pontoonHeightM);
  const submergedDepthM = Math.max(
    0.0,
    Math.min(params.pontoonHeightM, rawSubmerged),
  );
  if (submergedDepthM <= 0.0) {
    return { submergedDepthM: 0, buoyancyForceN: 0, verticalDampN: 0 };
  }
  const volume = params.pontoonAreaM2 * submergedDepthM;
  const buoyancyForceN = WATER_DENSITY_KG_M3 * GRAVITY_M_S2 * volume;
  const dragArea =
    params.pontoonAreaM2 * (submergedDepthM / params.pontoonHeightM);
  const linearDamp = -1850.0 * dragArea * params.pontoonVerticalVelMps;
  const quadDamp =
    -420.0 *
    dragArea *
    params.pontoonVerticalVelMps *
    Math.abs(params.pontoonVerticalVelMps);
  return {
    submergedDepthM,
    buoyancyForceN,
    verticalDampN: linearDamp + quadDamp,
  };
}

/**
 * Builds an {@link OceanVesselWakeEmitterInput} record aligned with `OceanVesselWakePacker`.
 */
export function createMaritimeWakeEmitter(params: {
  longitudeRadians: number;
  latitudeRadians: number;
  headingRad: number;
  speedMps: number;
  lengthMeters: number;
  beamMeters: number;
  shelterFactor: number;
  timeSeconds: number;
  positionWC: Cartesian3;
}): OceanVesselWakeEmitterInput {
  return {
    longitudeRadians: params.longitudeRadians,
    latitudeRadians: params.latitudeRadians,
    vx: Math.sin(params.headingRad) * params.speedMps,
    vy: Math.cos(params.headingRad) * params.speedMps,
    lengthMeters: params.lengthMeters,
    beamMeters: params.beamMeters,
    intensity: Math.min(
      2.0,
      (0.35 + params.speedMps * 0.08) * (0.5 + 0.5 * params.shelterFactor),
    ),
    phaseSeconds: params.timeSeconds,
    positionWC: {
      x: params.positionWC.x,
      y: params.positionWC.y,
      z: params.positionWC.z,
    },
  };
}

/**
 * 120 Hz fixed-timestep maritime rigid-body buoyancy and hydrodynamic controller in `f64` ECEF/ENU.
 */
export class MaritimeBuoyancyController {
  readonly ellipsoid: Ellipsoid;
  readonly massKg: number;
  readonly lengthMeters: number;
  readonly beamMeters: number;
  readonly draftMeters: number;
  readonly maxThrustN: number;
  longitudeRad: number;
  latitudeRad: number;
  headingRad: number;
  private _eastM = 0;
  private _northM = 0;
  private _heaveM = 0;
  private _heaveVel = 0;
  private _rollRad = 0;
  private _rollVel = 0;
  private _pitchRad = 0;
  private _pitchVel = 0;
  private _speedMps = 0;
  private _yawRate = 0;
  private _accumulator = 0;
  private _lastSubsteps = 0;
  private _lastShelter = 1.0;
  private _simTime = 0;

  constructor(options: MaritimeBuoyancyOptions = {}) {
    this.ellipsoid = options.ellipsoid ?? Ellipsoid.WGS84;
    this.longitudeRad = options.longitudeRad ?? 0.1268;
    this.latitudeRad = options.latitudeRad ?? 0.7625;
    this.headingRad = options.headingRad ?? 0.45;
    this.massKg = Math.max(500, options.massKg ?? 42000);
    this.lengthMeters = Math.max(4, options.lengthMeters ?? 28.0);
    this.beamMeters = Math.max(2, options.beamMeters ?? 7.2);
    this.draftMeters = Math.max(0.5, options.draftMeters ?? 2.4);
    this.maxThrustN = Math.max(0, options.maxThrustN ?? 140000);
  }

  private _substep(
    sea: MaritimeSeaState,
    controls: MaritimeControlInputs,
  ): void {
    const sinH = Math.sin(this.headingRad);
    const cosH = Math.cos(this.headingRad);
    const halfL = this.lengthMeters * 0.36;
    const halfB = this.beamMeters * 0.36;
    const pontoonArea = this.lengthMeters * this.beamMeters * 0.25;
    const pontoonH = this.draftMeters * 2.0;

    // 4-corner pontoon offsets in local ship frame (forward, starboard)
    const pontoons: readonly [number, number][] = [
      [halfL, -halfB],
      [halfL, halfB],
      [-halfL, -halfB],
      [-halfL, halfB],
    ];

    let totalFz = -this.massKg * GRAVITY_M_S2;
    let totalRollMoment = 0;
    let totalPitchMoment = 0;

    for (const [fwd, stbd] of pontoons) {
      const eOff = sinH * fwd + cosH * stbd;
      const nOff = cosH * fwd - sinH * stbd;
      const z = this._heaveM + stbd * this._rollRad - fwd * this._pitchRad;
      const vz = this._heaveVel + stbd * this._rollVel - fwd * this._pitchVel;
      const waterZ = evaluateAnalyticalOceanSurfaceHeight(
        this._eastM + eOff,
        this._northM + nOff,
        { ...sea, timeSeconds: this._simTime },
      );
      const sample = computeBuoyancyPontoonForces({
        waterHeightM: waterZ,
        pontoonZ: z,
        pontoonVerticalVelMps: vz,
        pontoonAreaM2: pontoonArea,
        pontoonHeightM: pontoonH,
      });
      const fVert = sample.buoyancyForceN + sample.verticalDampN;
      totalFz += fVert;
      totalRollMoment += stbd * fVert;
      totalPitchMoment -= fwd * fVert;
    }

    const iRoll = Math.max(
      1e3,
      0.14 * this.massKg * this.beamMeters * this.beamMeters,
    );
    const iPitch = Math.max(
      1e3,
      0.12 * this.massKg * this.lengthMeters * this.lengthMeters,
    );
    totalRollMoment -=
      2.2 * iRoll * this._rollVel + 1.8 * iRoll * this._rollRad;
    totalPitchMoment -=
      2.0 * iPitch * this._pitchVel + 1.4 * iPitch * this._pitchRad;

    this._heaveVel += (totalFz / this.massKg) * MARITIME_FIXED_DT;
    this._heaveM += this._heaveVel * MARITIME_FIXED_DT;
    this._rollVel += (totalRollMoment / iRoll) * MARITIME_FIXED_DT;
    this._rollRad = Math.max(
      -0.55,
      Math.min(0.55, this._rollRad + this._rollVel * MARITIME_FIXED_DT),
    );
    this._pitchVel += (totalPitchMoment / iPitch) * MARITIME_FIXED_DT;
    this._pitchRad = Math.max(
      -0.45,
      Math.min(0.45, this._pitchRad + this._pitchVel * MARITIME_FIXED_DT),
    );

    const throttle = Math.max(
      -0.4,
      Math.min(1.0, controls.engineThrottle ?? 0.5),
    );
    const thrustN = throttle * this.maxThrustN;
    const hullDragN =
      950.0 * this._speedMps +
      240.0 * this._speedMps * Math.abs(this._speedMps);
    this._speedMps += ((thrustN - hullDragN) / this.massKg) * MARITIME_FIXED_DT;

    const rudder = Math.max(-1, Math.min(1, controls.rudder ?? 0));
    const targetYaw =
      rudder * 0.08 * Math.min(1.2, Math.abs(this._speedMps) * 0.12);
    this._yawRate += (targetYaw - this._yawRate) * 4.5 * MARITIME_FIXED_DT;
    this.headingRad += this._yawRate * MARITIME_FIXED_DT;

    const dEast =
      Math.sin(this.headingRad) * this._speedMps * MARITIME_FIXED_DT;
    const dNorth =
      Math.cos(this.headingRad) * this._speedMps * MARITIME_FIXED_DT;
    this._eastM += dEast;
    this._northM += dNorth;
    const rEar = this.ellipsoid.maximumRadius;
    this.latitudeRad += dNorth / rEar;
    this.longitudeRad +=
      dEast / (rEar * Math.max(0.15, Math.cos(this.latitudeRad)));
    this._simTime += MARITIME_FIXED_DT;
  }

  /**
   * Accumulates frame delta and runs fixed `120 Hz` (`dt = 1/120` s) substeps deterministically.
   */
  step(
    dtSeconds: number,
    sea: MaritimeSeaState,
    controls: MaritimeControlInputs = {},
  ): MaritimeBuoyancySnapshot {
    this._lastShelter = Math.max(
      0.04,
      Math.min(1.0, sea.coastalShelterFactor ?? 1.0),
    );
    if (Number.isFinite(dtSeconds) && dtSeconds > 0) {
      this._accumulator += Math.min(dtSeconds, 0.25);
    }
    let count = 0;
    while (
      this._accumulator >= MARITIME_FIXED_DT - 1e-12 &&
      count < MAX_SUBSTEPS_PER_FRAME
    ) {
      this._substep(sea, controls);
      this._accumulator -= MARITIME_FIXED_DT;
      count++;
    }
    this._lastSubsteps = count;
    return this.getSnapshot();
  }

  getOceanWakeSource(): OceanGlobeWaterWakeSource {
    const pos = Cartesian3.fromRadians(
      this.longitudeRad,
      this.latitudeRad,
      this._heaveM,
      this.ellipsoid,
    );
    const emitter = createMaritimeWakeEmitter({
      longitudeRadians: this.longitudeRad,
      latitudeRadians: this.latitudeRad,
      headingRad: this.headingRad,
      speedMps: this._speedMps,
      lengthMeters: this.lengthMeters,
      beamMeters: this.beamMeters,
      shelterFactor: this._lastShelter,
      timeSeconds: this._simTime,
      positionWC: pos,
    });
    return {
      vesselWakeEnabled: true,
      vesselWakeIntensity: 1.0,
      vesselWakeEmitters: [emitter],
    };
  }

  getSnapshot(): MaritimeBuoyancySnapshot {
    const pos = Cartesian3.fromRadians(
      this.longitudeRad,
      this.latitudeRad,
      this._heaveM,
      this.ellipsoid,
    );
    const enu = Transforms.eastNorthUpToFixedFrame(pos, this.ellipsoid);
    const enuRot = Matrix3.fromColumnMajorArray([
      enu[0],
      enu[1],
      enu[2],
      enu[4],
      enu[5],
      enu[6],
      enu[8],
      enu[9],
      enu[10],
    ]);
    const qBase = Quaternion.fromRotationMatrix(enuRot);
    const qYaw = Quaternion.fromAxisAngle(Cartesian3.UNIT_Z, -this.headingRad);
    const qPitch = Quaternion.fromAxisAngle(Cartesian3.UNIT_X, this._pitchRad);
    const qRoll = Quaternion.fromAxisAngle(Cartesian3.UNIT_Y, this._rollRad);
    const qLocal = Quaternion.multiply(
      qYaw,
      Quaternion.multiply(qPitch, qRoll, new Quaternion()),
      new Quaternion(),
    );
    const orientation = Quaternion.multiply(qBase, qLocal, new Quaternion());
    return {
      position: pos,
      longitudeRad: this.longitudeRad,
      latitudeRad: this.latitudeRad,
      heaveMeters: this._heaveM,
      rollRad: this._rollRad,
      pitchRad: this._pitchRad,
      headingRad: this.headingRad,
      speedMps: this._speedMps,
      orientation,
      substepsExecuted: this._lastSubsteps,
      wakeSource: this.getOceanWakeSource(),
    };
  }
}

export default MaritimeBuoyancyController;
