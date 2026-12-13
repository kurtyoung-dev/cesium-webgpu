import { Cartesian3, Ellipsoid, Matrix3, Quaternion } from "@cesium/core";

/**
 * Control inputs and environmental coupling for {@link FlightDynamicsController}.
 */
export interface FlightControlInputs {
  readonly throttle?: number;
  readonly elevator?: number;
  readonly aileron?: number;
  readonly rudder?: number;
  readonly flaps?: number;
}

/**
 * Snapshot returned after stepping the 6-DOF ECEF RK4 flight integrator.
 */
export interface FlightDynamicsSnapshot {
  readonly position: Cartesian3;
  readonly velocityEcef: Cartesian3;
  readonly orientation: Quaternion;
  readonly angularVelocityBody: Cartesian3;
  readonly altitudeMeters: number;
  readonly aglMeters: number;
  readonly trueAirspeedMps: number;
  readonly angleOfAttackRad: number;
  readonly mach: number;
  readonly airDensityKgM3: number;
  readonly totalEnergyJ: number;
}

export interface FlightDynamicsOptions {
  position?: Cartesian3;
  velocityEcef?: Cartesian3;
  orientation?: Quaternion;
  massKg?: number;
  wingAreaM2?: number;
  wingspanM?: number;
  chordM?: number;
  maxThrustN?: number;
  ellipsoid?: Ellipsoid;
}

interface StateVector {
  px: number;
  py: number;
  pz: number;
  vx: number;
  vy: number;
  vz: number;
  qx: number;
  qy: number;
  qz: number;
  qw: number;
  wx: number;
  wy: number;
  wz: number;
}

const GRAVITY_MU_WGS84 = 3.986004418e14;
const SEA_LEVEL_DENSITY = 1.225;
const R_AIR = 287.058;
const GAMMA_AIR = 1.4;
const MAX_STEP_SECONDS = 0.05;

/**
 * Computes US Standard Atmosphere 1976 density, temperature, and speed of sound up to 86 km.
 * @param {number} altitudeMeters - Geometric altitude above ellipsoid in meters.
 * @returns {{ density: number; temperatureK: number; speedOfSoundMps: number }} Atmosphere sample.
 */
export function isaAtmosphereAtAltitudeMeters(altitudeMeters: number): {
  density: number;
  temperatureK: number;
  speedOfSoundMps: number;
} {
  const h = Math.max(-500, Math.min(86000, altitudeMeters));
  let temperatureK: number;
  let pressurePa: number;
  if (h <= 11000) {
    temperatureK = 288.15 - 0.0065 * h;
    pressurePa = 101325 * Math.pow(temperatureK / 288.15, 5.255877);
  } else if (h <= 20000) {
    temperatureK = 216.65;
    pressurePa = 22632.06 * Math.exp(-0.000157688 * (h - 11000));
  } else if (h <= 32000) {
    temperatureK = 216.65 + 0.001 * (h - 20000);
    pressurePa = 5474.889 * Math.pow(216.65 / temperatureK, 34.16319);
  } else {
    temperatureK = Math.max(186.87, 228.65 + 0.0028 * (h - 32000));
    pressurePa = 868.0187 * Math.exp(-0.000148 * (h - 32000));
  }
  const density = pressurePa / (R_AIR * temperatureK);
  const speedOfSoundMps = Math.sqrt(GAMMA_AIR * R_AIR * temperatureK);
  return { density, temperatureK, speedOfSoundMps };
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function normalizeQuat(s: StateVector): void {
  const len = Math.hypot(s.qx, s.qy, s.qz, s.qw) || 1;
  const inv = 1 / len;
  s.qx *= inv;
  s.qy *= inv;
  s.qz *= inv;
  s.qw *= inv;
}

const scratchRot = new Matrix3();
const scratchQuat = new Quaternion();

function rotateBodyToWorld(
  s: StateVector,
  bx: number,
  by: number,
  bz: number,
): [number, number, number] {
  scratchQuat.x = s.qx;
  scratchQuat.y = s.qy;
  scratchQuat.z = s.qz;
  scratchQuat.w = s.qw;
  Matrix3.fromQuaternion(scratchQuat, scratchRot);
  return [
    scratchRot[0] * bx + scratchRot[3] * by + scratchRot[6] * bz,
    scratchRot[1] * bx + scratchRot[4] * by + scratchRot[7] * bz,
    scratchRot[2] * bx + scratchRot[5] * by + scratchRot[8] * bz,
  ];
}

function rotateWorldToBody(
  s: StateVector,
  wx: number,
  wy: number,
  wz: number,
): [number, number, number] {
  scratchQuat.x = s.qx;
  scratchQuat.y = s.qy;
  scratchQuat.z = s.qz;
  scratchQuat.w = s.qw;
  Matrix3.fromQuaternion(scratchQuat, scratchRot);
  return [
    scratchRot[0] * wx + scratchRot[1] * wy + scratchRot[2] * wz,
    scratchRot[3] * wx + scratchRot[4] * wy + scratchRot[5] * wz,
    scratchRot[6] * wx + scratchRot[7] * wy + scratchRot[8] * wz,
  ];
}

/**
 * Evaluates clean-room aerodynamic forces and moments in body frame (`+X` forward, `+Y` right wing, `+Z` down-body).
 */
export function computeAerodynamicForces(params: {
  bodyVelX: number;
  bodyVelY: number;
  bodyVelZ: number;
  angularVelBody: readonly [number, number, number];
  densityKgM3: number;
  wingAreaM2: number;
  wingspanM: number;
  chordM: number;
  throttle: number;
  maxThrustN: number;
  aileron: number;
  elevator: number;
  rudder: number;
  flaps: number;
}): {
  fx: number;
  fy: number;
  fz: number;
  mx: number;
  my: number;
  mz: number;
  alpha: number;
  airspeed: number;
} {
  const airspeed = Math.hypot(
    params.bodyVelX,
    params.bodyVelY,
    params.bodyVelZ,
  );
  const qDyn = 0.5 * params.densityKgM3 * airspeed * airspeed;
  const safeV = Math.max(airspeed, 1.0);
  const alpha = Math.atan2(params.bodyVelZ, Math.max(0.5, params.bodyVelX));
  const beta = clamp(
    Math.asin(clamp(params.bodyVelY / safeV, -0.95, 0.95)),
    -0.6,
    0.6,
  );

  const clRaw =
    0.28 + 4.8 * alpha + 0.45 * params.flaps + 0.35 * params.elevator;
  const cl = clamp(clRaw, -1.45, 1.75);
  const ar =
    (params.wingspanM * params.wingspanM) / Math.max(1e-3, params.wingAreaM2);
  const cd0 = 0.022 + 0.03 * params.flaps * params.flaps;
  const cd = cd0 + (cl * cl) / (Math.PI * ar * 0.82);
  const cy = -0.55 * beta + 0.16 * params.rudder;

  const lift = qDyn * params.wingAreaM2 * cl;
  const drag = qDyn * params.wingAreaM2 * cd;
  const side = qDyn * params.wingAreaM2 * cy;

  const cosA = Math.cos(alpha);
  const sinA = Math.sin(alpha);
  const thrustDensityRatio = clamp(
    params.densityKgM3 / SEA_LEVEL_DENSITY,
    0.05,
    1.25,
  );
  const thrust =
    clamp(params.throttle, 0, 1) * params.maxThrustN * thrustDensityRatio;

  const fx = thrust - drag * cosA + lift * sinA;
  const fy = side;
  const fz = -drag * sinA - lift * cosA;

  const [p, q, r] = params.angularVelBody;
  const pHat = (p * params.wingspanM) / (2 * safeV);
  const qHat = (q * params.chordM) / (2 * safeV);
  const rHat = (r * params.wingspanM) / (2 * safeV);

  const clMom = -0.45 * pHat - 0.12 * beta + 0.22 * params.aileron;
  const cmMom = -0.32 * alpha - 3.8 * qHat + 0.48 * params.elevator;
  const cnMom = 0.14 * beta - 0.24 * rHat + 0.18 * params.rudder;

  return {
    fx,
    fy,
    fz,
    mx: qDyn * params.wingAreaM2 * params.wingspanM * clMom,
    my: qDyn * params.wingAreaM2 * params.chordM * cmMom,
    mz: qDyn * params.wingAreaM2 * params.wingspanM * cnMom,
    alpha,
    airspeed,
  };
}

/**
 * Pure double-precision (`f64`) ECEF 6-DOF flight dynamics RK4 integrator.
 * Keeps all world coordinates in double precision (`Cartesian3`/`Quaternion`) and never
 * touches backend-specific GPU handles.
 */
export class FlightDynamicsController {
  readonly ellipsoid: Ellipsoid;
  readonly massKg: number;
  readonly wingAreaM2: number;
  readonly wingspanM: number;
  readonly chordM: number;
  readonly maxThrustN: number;
  private readonly _ix: number;
  private readonly _iy: number;
  private readonly _iz: number;
  private readonly _state: StateVector;
  private _lastAlphaRad = 0;
  private _lastAirspeed = 0;
  private _lastDensity = SEA_LEVEL_DENSITY;
  private _lastMach = 0;
  private _lastAltitudeMeters = 0;
  private _lastAglMeters = 0;

  constructor(options: FlightDynamicsOptions = {}) {
    this.ellipsoid = options.ellipsoid ?? Ellipsoid.WGS84;
    this.massKg = Math.max(100, options.massKg ?? 6800);
    this.wingAreaM2 = Math.max(1, options.wingAreaM2 ?? 28.0);
    this.wingspanM = Math.max(2, options.wingspanM ?? 14.5);
    this.chordM = Math.max(0.4, options.chordM ?? 2.1);
    this.maxThrustN = Math.max(0, options.maxThrustN ?? 58000);
    this._ix = 0.09 * this.massKg * this.wingspanM * this.wingspanM;
    this._iy = 0.12 * this.massKg * this.wingspanM * this.chordM;
    this._iz = 0.18 * this.massKg * this.wingspanM * this.wingspanM;

    const p0 =
      options.position ??
      Cartesian3.fromDegrees(7.27, 43.69, 1200, this.ellipsoid);
    const v0 = options.velocityEcef ?? new Cartesian3(0, 0, 0);
    const q0 = options.orientation ?? Quaternion.clone(Quaternion.IDENTITY);
    this._state = {
      px: p0.x,
      py: p0.y,
      pz: p0.z,
      vx: v0.x,
      vy: v0.y,
      vz: v0.z,
      qx: q0.x,
      qy: q0.y,
      qz: q0.z,
      qw: q0.w,
      wx: 0,
      wy: 0,
      wz: 0,
    };
    normalizeQuat(this._state);
  }

  private _derivative(
    s: StateVector,
    controls: FlightControlInputs,
    windEcef: Cartesian3,
  ): StateVector {
    const rMag = Math.max(1.0, Math.hypot(s.px, s.py, s.pz));
    const gravAccel = -GRAVITY_MU_WGS84 / (rMag * rMag);
    const gx = gravAccel * (s.px / rMag);
    const gy = gravAccel * (s.py / rMag);
    const gz = gravAccel * (s.pz / rMag);

    const alt = rMag - this.ellipsoid.maximumRadius;
    const atmo = isaAtmosphereAtAltitudeMeters(alt);
    const relVx = s.vx - windEcef.x;
    const relVy = s.vy - windEcef.y;
    const relVz = s.vz - windEcef.z;
    const [bvx, bvy, bvz] = rotateWorldToBody(s, relVx, relVy, relVz);

    const aero = computeAerodynamicForces({
      bodyVelX: bvx,
      bodyVelY: bvy,
      bodyVelZ: bvz,
      angularVelBody: [s.wx, s.wy, s.wz],
      densityKgM3: atmo.density,
      wingAreaM2: this.wingAreaM2,
      wingspanM: this.wingspanM,
      chordM: this.chordM,
      throttle: controls.throttle ?? 0.65,
      maxThrustN: this.maxThrustN,
      aileron: clamp(controls.aileron ?? 0, -1, 1),
      elevator: clamp(controls.elevator ?? 0, -1, 1),
      rudder: clamp(controls.rudder ?? 0, -1, 1),
      flaps: clamp(controls.flaps ?? 0, 0, 1),
    });

    const [fwx, fwy, fwz] = rotateBodyToWorld(s, aero.fx, aero.fy, aero.fz);
    const invM = 1 / this.massKg;

    const dq = {
      x: 0.5 * (s.qw * s.wx + s.qy * s.wz - s.qz * s.wy),
      y: 0.5 * (s.qw * s.wy - s.qx * s.wz + s.qz * s.wx),
      z: 0.5 * (s.qw * s.wz + s.qx * s.wy - s.qy * s.wx),
      w: 0.5 * (-s.qx * s.wx - s.qy * s.wy - s.qz * s.wz),
    };

    const dWx = (aero.mx - (this._iz - this._iy) * s.wy * s.wz) / this._ix;
    const dWy = (aero.my - (this._ix - this._iz) * s.wz * s.wx) / this._iy;
    const dWz = (aero.mz - (this._iy - this._ix) * s.wx * s.wy) / this._iz;

    return {
      px: s.vx,
      py: s.vy,
      pz: s.vz,
      vx: gx + fwx * invM,
      vy: gy + fwy * invM,
      vz: gz + fwz * invM,
      qx: dq.x,
      qy: dq.y,
      qz: dq.z,
      qw: dq.w,
      wx: dWx,
      wy: dWy,
      wz: dWz,
    };
  }

  /**
   * Advances the 6-DOF aircraft state by `dtSeconds` using fixed substeps of 4th-order Runge-Kutta.
   */
  step(
    dtSeconds: number,
    controls: FlightControlInputs = {},
    terrainHeightMeters = 0,
    windEcef: Cartesian3 = Cartesian3.ZERO,
  ): FlightDynamicsSnapshot {
    if (!Number.isFinite(dtSeconds) || dtSeconds <= 0) {
      return this.getSnapshot();
    }
    let remaining = Math.min(dtSeconds, 0.25);
    while (remaining > 1e-9) {
      const h = Math.min(remaining, MAX_STEP_SECONDS);
      remaining -= h;
      const s0 = this._state;
      const k1 = this._derivative(s0, controls, windEcef);
      const addScaled = (k: StateVector, f: number): StateVector => {
        const out: StateVector = {
          px: s0.px + k.px * f,
          py: s0.py + k.py * f,
          pz: s0.pz + k.pz * f,
          vx: s0.vx + k.vx * f,
          vy: s0.vy + k.vy * f,
          vz: s0.vz + k.vz * f,
          qx: s0.qx + k.qx * f,
          qy: s0.qy + k.qy * f,
          qz: s0.qz + k.qz * f,
          qw: s0.qw + k.qw * f,
          wx: s0.wx + k.wx * f,
          wy: s0.wy + k.wy * f,
          wz: s0.wz + k.wz * f,
        };
        normalizeQuat(out);
        return out;
      };
      const k2 = this._derivative(addScaled(k1, h * 0.5), controls, windEcef);
      const k3 = this._derivative(addScaled(k2, h * 0.5), controls, windEcef);
      const k4 = this._derivative(addScaled(k3, h), controls, windEcef);

      const h6 = h / 6;
      const keys = Object.keys(s0) as (keyof StateVector)[];
      for (const key of keys) {
        s0[key] += h6 * (k1[key] + 2 * k2[key] + 2 * k3[key] + k4[key]);
      }
      normalizeQuat(s0);

      const posCarto = this.ellipsoid.cartesianToCartographic(
        new Cartesian3(s0.px, s0.py, s0.pz),
      );
      const altM = posCarto ? posCarto.height : 0;
      const minAglHeight = terrainHeightMeters + 1.5;
      if (posCarto && altM < minAglHeight) {
        const up = this.ellipsoid.geodeticSurfaceNormal(
          new Cartesian3(s0.px, s0.py, s0.pz),
          new Cartesian3(),
        );
        const corr = minAglHeight - altM;
        s0.px += up.x * corr;
        s0.py += up.y * corr;
        s0.pz += up.z * corr;
        const vn = s0.vx * up.x + s0.vy * up.y + s0.vz * up.z;
        if (vn < 0) {
          s0.vx -= up.x * vn;
          s0.vy -= up.y * vn;
          s0.vz -= up.z * vn;
        }
        s0.vx *= 0.992;
        s0.vy *= 0.992;
        s0.vz *= 0.992;
      }
    }

    const s = this._state;
    const pos = new Cartesian3(s.px, s.py, s.pz);
    const carto = this.ellipsoid.cartesianToCartographic(pos);
    this._lastAltitudeMeters = carto ? carto.height : 0;
    this._lastAglMeters = Math.max(
      0,
      this._lastAltitudeMeters - terrainHeightMeters,
    );
    const atmo = isaAtmosphereAtAltitudeMeters(this._lastAltitudeMeters);
    this._lastDensity = atmo.density;
    const relVx = s.vx - windEcef.x;
    const relVy = s.vy - windEcef.y;
    const relVz = s.vz - windEcef.z;
    const [bvx, , bvz] = rotateWorldToBody(s, relVx, relVy, relVz);
    this._lastAirspeed = Math.hypot(relVx, relVy, relVz);
    this._lastAlphaRad = Math.atan2(bvz, Math.max(0.5, bvx));
    this._lastMach = this._lastAirspeed / Math.max(1, atmo.speedOfSoundMps);
    return this.getSnapshot();
  }

  getSnapshot(): FlightDynamicsSnapshot {
    const s = this._state;
    const vSq = s.vx * s.vx + s.vy * s.vy + s.vz * s.vz;
    const pe = this.massKg * 9.80665 * Math.max(0, this._lastAltitudeMeters);
    return {
      position: new Cartesian3(s.px, s.py, s.pz),
      velocityEcef: new Cartesian3(s.vx, s.vy, s.vz),
      orientation: new Quaternion(s.qx, s.qy, s.qz, s.qw),
      angularVelocityBody: new Cartesian3(s.wx, s.wy, s.wz),
      altitudeMeters: this._lastAltitudeMeters,
      aglMeters: this._lastAglMeters,
      trueAirspeedMps: this._lastAirspeed,
      angleOfAttackRad: this._lastAlphaRad,
      mach: this._lastMach,
      airDensityKgM3: this._lastDensity,
      totalEnergyJ: 0.5 * this.massKg * vSq + pe,
    };
  }
}

export function stepFlightDynamicsRk4(
  controller: FlightDynamicsController,
  dtSeconds: number,
  controls?: FlightControlInputs,
  terrainHeightMeters?: number,
  windEcef?: Cartesian3,
): FlightDynamicsSnapshot {
  return controller.step(dtSeconds, controls, terrainHeightMeters, windEcef);
}

export default FlightDynamicsController;
