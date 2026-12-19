/**
 * Fast zero-allocation ocean circulation prior, IEEE-754 binary16 packing, and
 * precomputed analytic degree-2 equilibrium-tide evaluator used by
 * {@link HydroFlowClipmap}.
 *
 * Precomputing Moon/Sun ECEF unit vectors and scalar amplitudes once per
 * clipmap refresh (instead of calling `TideModel.evaluate()` 3x per texel =
 * 110,592x per refresh) eliminates the 120 ms main-thread stall at high clock
 * multipliers while preserving bit-faithful equilibrium tide heights.
 *
 * @module Scene/HydroFlowEvaluator
 */

import { Cartesian3, defined, JulianDate } from "@cesium/core";
import type { FlowSampleResult } from "../Core/HydroFlowTileCodec.js";
import type TideConstituentGrid from "../Core/TideConstituentGrid.js";
import TideModel from "../Core/TideModel.js";
import type { HydroFlowArchiveCache } from "./HydroFlowArchiveCache.js";
import {
  sampleOceanBasinFastPacked,
  type OceanBasinTensorSet,
} from "./OceanBasinTensorMap.js";

export const HYDRO_FLOW_WEBGL_VEL_MAX_MPS = 4.0;
export const HYDRO_FLOW_WEBGL_SHIFT_MAX_M = 8.0;

export const TWO_PI = Math.PI * 2.0;
export const HALF_PI = Math.PI * 0.5;
export const RAD_TO_DEG = 180.0 / Math.PI;
export const WGS84_MEAN_RADIUS_M = 6371008.8;
export const SECONDS_PER_YEAR = 365.2422 * 86400.0;

export interface EquilibriumTideFrame {
  valid: boolean;
  mX: number;
  mY: number;
  mZ: number;
  sX: number;
  sY: number;
  sZ: number;
  ampMoon: number;
  ampSun: number;
  ampPerm: number;
}

export interface AnalyticTideSample {
  etaM: number;
  dEtaDLon: number;
  dEtaDLat: number;
}

// Reusable scratch buffers for exact IEEE-754 float32 -> float16 conversion.
const f32ViewScratch = new Float32Array(1);
const u32ViewScratch = new Uint32Array(f32ViewScratch.buffer);

const scratchMoonFixed = new Cartesian3();
const scratchSunFixed = new Cartesian3();

/**
 * Converts a finite JavaScript number to IEEE-754 binary16 (uint16 bits),
 * matching WGSL `unpack2x16float` bit-for-bit.
 */
export function float32ToFloat16(val: number): number {
  if (!Number.isFinite(val)) {
    return 0;
  }
  f32ViewScratch[0] = val;
  const x = u32ViewScratch[0];
  const sign = (x >>> 16) & 0x8000;
  let exp = ((x >>> 23) & 0xff) - 127 + 15;
  let mant = x & 0x7fffff;

  if (exp <= 0) {
    if (exp < -10) {
      return sign;
    }
    mant = (mant | 0x800000) >>> (1 - exp);
    if ((mant & 0x1000) !== 0) {
      mant += 0x2000;
    }
    return sign | (mant >>> 13);
  }
  if (exp >= 31) {
    return sign | 0x7bff; // clamp to max finite half (65504)
  }
  if ((mant & 0x1000) !== 0) {
    mant += 0x2000;
    if ((mant & 0x800000) !== 0) {
      mant = 0;
      exp += 1;
      if (exp >= 31) {
        return sign | 0x7bff;
      }
    }
  }
  return sign | (exp << 10) | (mant >>> 13);
}

/**
 * Packs two numbers into one uint32 matching WGSL `pack2x16float(vec2(a, b))`.
 */
export function packHalf2x16(a: number, b: number): number {
  return (
    ((float32ToFloat16(a) & 0xffff) |
      ((float32ToFloat16(b) & 0xffff) << 16)) >>>
    0
  );
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function wrapLonRad(lon: number): number {
  let x = lon;
  while (x < -Math.PI) {
    x += TWO_PI;
  }
  while (x >= Math.PI) {
    x -= TWO_PI;
  }
  return x;
}

export function encodeSignedU8(val: number, maxAbs: number): number {
  return clamp(
    Math.round((clamp(val, -maxAbs, maxAbs) / (2.0 * maxAbs) + 0.5) * 255.0),
    0,
    255,
  );
}

export function encodeUnitU8(val: number): number {
  return clamp(Math.round(clamp(val, 0.0, 1.0) * 255.0), 0, 255);
}

/**
 * Precomputes Moon and Sun ECEF unit vectors and degree-2 equilibrium tide
 * amplitudes ONCE for a given `JulianDate`, matching {@link TideModel.evaluate}
 * at `r = WGS84_MEAN_RADIUS_M`.
 */
export function prepareEquilibriumTideFrame(
  time: JulianDate | undefined,
  out: EquilibriumTideFrame,
): EquilibriumTideFrame {
  if (!defined(time)) {
    out.valid = false;
    return out;
  }
  const moon = TideModel.computeMoonPositionFixed(time, scratchMoonFixed);
  const sun = TideModel.computeSunPositionFixed(time, scratchSunFixed);
  const dMoon = Math.hypot(moon.x, moon.y, moon.z);
  const dSun = Math.hypot(sun.x, sun.y, sun.z);
  const r2 = WGS84_MEAN_RADIUS_M * WGS84_MEAN_RADIUS_M;
  const gamma = TideModel.DIMINISHING_FACTOR;

  if (dMoon > 0.0) {
    const invDMoon = 1.0 / dMoon;
    out.mX = moon.x * invDMoon;
    out.mY = moon.y * invDMoon;
    out.mZ = moon.z * invDMoon;
    out.ampMoon =
      (gamma * (TideModel.GM_MOON / TideModel.STANDARD_GRAVITY) * r2) /
      (dMoon * dMoon * dMoon);
  } else {
    out.mX = 0.0;
    out.mY = 0.0;
    out.mZ = 0.0;
    out.ampMoon = 0.0;
  }

  if (dSun > 0.0) {
    const invDSun = 1.0 / dSun;
    out.sX = sun.x * invDSun;
    out.sY = sun.y * invDSun;
    out.sZ = sun.z * invDSun;
    out.ampSun =
      (gamma * (TideModel.GM_SUN / TideModel.STANDARD_GRAVITY) * r2) /
      (dSun * dSun * dSun);
  } else {
    out.sX = 0.0;
    out.sY = 0.0;
    out.sZ = 0.0;
    out.ampSun = 0.0;
  }

  out.ampPerm = TideModel.LOVE_H2 * TideModel.PERMANENT_TIDE_COEFFICIENT * r2;
  out.valid = true;
  return out;
}

/**
 * Evaluates equilibrium tide elevation `etaM` and its exact analytic spatial
 * derivatives `(dEtaDLon, dEtaDLat)` from precomputed unit-sphere trig values.
 */
export function evaluateAnalyticEquilibriumTide(
  frame: EquilibriumTideFrame,
  cosLat: number,
  sinLat: number,
  cosLon: number,
  sinLon: number,
  out: AnalyticTideSample,
): AnalyticTideSample {
  const nx = cosLat * cosLon;
  const ny = cosLat * sinLon;
  const nz = sinLat;

  let cM = frame.mX * nx + frame.mY * ny + frame.mZ * nz;
  if (cM > 1.0) {
    cM = 1.0;
  } else if (cM < -1.0) {
    cM = -1.0;
  }
  let cS = frame.sX * nx + frame.sY * ny + frame.sZ * nz;
  if (cS > 1.0) {
    cS = 1.0;
  } else if (cS < -1.0) {
    cS = -1.0;
  }

  const ampM = frame.ampMoon;
  const ampS = frame.ampSun;
  const ampP = frame.ampPerm;

  out.etaM =
    ampM * (1.5 * cM * cM - 0.5) +
    ampS * (1.5 * cS * cS - 0.5) +
    ampP * (1.5 * sinLat * sinLat - 0.5);

  const dnLonX = -cosLat * sinLon;
  const dnLonY = cosLat * cosLon;
  const dnLatX = -sinLat * cosLon;
  const dnLatY = -sinLat * sinLon;
  const dnLatZ = cosLat;

  const kM = 3.0 * ampM * cM;
  const kS = 3.0 * ampS * cS;

  out.dEtaDLon =
    kM * (frame.mX * dnLonX + frame.mY * dnLonY) +
    kS * (frame.sX * dnLonX + frame.sY * dnLonY);
  out.dEtaDLat =
    kM * (frame.mX * dnLatX + frame.mY * dnLatY + frame.mZ * dnLatZ) +
    kS * (frame.sX * dnLatX + frame.sY * dnLatY + frame.sZ * dnLatZ) +
    3.0 * ampP * sinLat * cosLat;
  return out;
}

/**
 * Deterministic zero-byte planetary surface ocean circulation prior:
 * captures trade-wind equatorial currents, equatorial countercurrent,
 * mid-latitude westerlies, western boundary intensification (Gulf Stream,
 * Kuroshio, Agulhas, Brazil, East Australian currents), and the Antarctic
 * Circumpolar Current, plus boundary-jet shear turbulence.
 */
export function evaluateProceduralOceanCurrent(
  lonRad: number,
  latRad: number,
  out: FlowSampleResult,
): FlowSampleResult {
  const latDeg = latRad * RAD_TO_DEG;
  const lonDeg = wrapLonRad(lonRad) * RAD_TO_DEG;
  const absLat = Math.abs(latDeg);
  const hemi = latDeg >= 0.0 ? 1.0 : -1.0;

  let u =
    0.36 * Math.exp(-(((latDeg - 5.5) / 3.8) ** 2)) -
    0.44 * Math.exp(-(((absLat - 14.5) / 8.5) ** 2)) +
    0.26 * Math.exp(-(((absLat - 44.0) / 11.0) ** 2)) +
    0.68 * Math.exp(-(((latDeg + 52.5) / 8.5) ** 2));

  let v = 0.06 * Math.sin(lonRad * 2.0 + 0.6) * Math.sin(latRad * 2.0);
  let turb = 0.08 + 0.14 * Math.exp(-(((latDeg + 52.5) / 9.0) ** 2));

  // Gulf Stream (NW Atlantic: 25N..44N, 80W..50W -> NE jet up to 1.55 m/s)
  const gsDx = (lonDeg + 71.0 - (latDeg - 28.0) * 0.85) / 7.5;
  const gsDy = (latDeg - 35.5) / 8.5;
  const gs = Math.exp(-(gsDx * gsDx + gsDy * gsDy));
  u += 1.05 * gs;
  v += 1.12 * gs;
  turb += 0.58 * gs;

  // Kuroshio Current (NW Pacific: 22N..40N, 125E..152E -> NE jet up to 1.45 m/s)
  const kuDx = (lonDeg - 137.0 - (latDeg - 28.0) * 0.75) / 8.0;
  const kuDy = (latDeg - 32.5) / 8.0;
  const ku = Math.exp(-(kuDx * kuDx + kuDy * kuDy));
  u += 1.02 * ku;
  v += 0.98 * ku;
  turb += 0.54 * ku;

  // Agulhas Current (SW Indian: 26S..40S, 18E..36E -> SW jet + retroflection)
  const agDx = (lonDeg - 28.5) / 7.5;
  const agDy = (latDeg + 33.5) / 6.5;
  const ag = Math.exp(-(agDx * agDx + agDy * agDy));
  u -= 0.85 * ag;
  v -= 0.95 * ag;
  turb += 0.62 * ag;

  // Brazil Current (SW Atlantic: 18S..38S, 54W..36W -> SSW jet)
  const brDx = (lonDeg + 44.0) / 7.5;
  const brDy = (latDeg + 28.0) / 9.0;
  const br = Math.exp(-(brDx * brDx + brDy * brDy));
  u -= 0.25 * br;
  v -= 0.68 * br;
  turb += 0.3 * br;

  // East Australian Current (SW Pacific: 20S..38S, 148E..160E -> S jet)
  const eaDx = (lonDeg - 154.0) / 6.5;
  const eaDy = (latDeg + 29.0) / 8.0;
  const ea = Math.exp(-(eaDx * eaDx + eaDy * eaDy));
  u += 0.12 * ea;
  v -= 0.74 * ea;
  turb += 0.34 * ea;

  const polarFade = clamp((86.0 - absLat) / 10.0, 0.0, 1.0);
  const eqCoriolis =
    0.05 * hemi * Math.sin(lonRad * 3.0) * Math.exp(-((absLat / 20.0) ** 2));
  out.uMps = (u + eqCoriolis) * polarFade;
  out.vMps = v * polarFade;
  out.turbulence = clamp(turb * polarFade, 0.0, 1.0);
  out.tidalWeight = 1.0;
  out.valid = true;
  return out;
}

const HydroFlowEvaluator = {
  float32ToFloat16,
  packHalf2x16,
  clamp,
  wrapLonRad,
  encodeSignedU8,
  encodeUnitU8,
  prepareEquilibriumTideFrame,
  evaluateAnalyticEquilibriumTide,
  evaluateProceduralOceanCurrent,
  buildRing0BasePrior,
  packHydroWebGLAtlasBytes,
  sampleTwoRingClipmap,
};
export default HydroFlowEvaluator;

export interface HydroFlowSampleLike {
  uMps: number;
  vMps: number;
  surfaceShiftM: number;
  turbulence: number;
}

export function buildRing0BasePrior(
  ring0Width: number,
  ring0Height: number,
  scratchFlow: FlowSampleResult,
): Float32Array {
  const base = new Float32Array(ring0Width * ring0Height * 4);
  for (let y = 0; y < ring0Height; y++) {
    const latR = clamp(
      -HALF_PI + ((y + 0.5) / ring0Height) * Math.PI,
      -HALF_PI + 1.0e-4,
      HALF_PI - 1.0e-4,
    );
    const rowOff = y * ring0Width;
    for (let x = 0; x < ring0Width; x++) {
      const lonR = -Math.PI + ((x + 0.5) / ring0Width) * TWO_PI;
      evaluateProceduralOceanCurrent(lonR, latR, scratchFlow);
      const o4 = (rowOff + x) * 4;
      base[o4] = scratchFlow.uMps;
      base[o4 + 1] = scratchFlow.vMps;
      base[o4 + 2] = scratchFlow.turbulence;
      base[o4 + 3] = scratchFlow.tidalWeight;
    }
  }
  return base;
}

export function packHydroWebGLAtlasBytes(
  ring0Width: number,
  ring0Height: number,
  ring1Size: number,
  webglAtlasWidth: number,
  ring0F32: Float32Array,
  ring1F32: Float32Array,
  webglBytes: Uint8Array,
): void {
  const r0Count = ring0Width * ring0Height;
  for (let i = 0; i < r0Count; i++) {
    const i4 = i * 4;
    webglBytes[i4] = encodeSignedU8(ring0F32[i4], HYDRO_FLOW_WEBGL_VEL_MAX_MPS);
    webglBytes[i4 + 1] = encodeSignedU8(
      ring0F32[i4 + 1],
      HYDRO_FLOW_WEBGL_VEL_MAX_MPS,
    );
    webglBytes[i4 + 2] = encodeSignedU8(
      ring0F32[i4 + 2],
      HYDRO_FLOW_WEBGL_SHIFT_MAX_M,
    );
    webglBytes[i4 + 3] = encodeUnitU8(ring0F32[i4 + 3]);
  }
  for (let ty = 0; ty < ring1Size; ty++) {
    const webglRowOffset = (ring0Height + ty) * webglAtlasWidth;
    const r1RowOffset = ty * ring1Size;
    for (let tx = 0; tx < ring1Size; tx++) {
      const c4 = (r1RowOffset + tx) * 4;
      const w4 = (webglRowOffset + tx) * 4;
      webglBytes[w4] = encodeSignedU8(
        ring1F32[c4],
        HYDRO_FLOW_WEBGL_VEL_MAX_MPS,
      );
      webglBytes[w4 + 1] = encodeSignedU8(
        ring1F32[c4 + 1],
        HYDRO_FLOW_WEBGL_VEL_MAX_MPS,
      );
      webglBytes[w4 + 2] = encodeSignedU8(
        ring1F32[c4 + 2],
        HYDRO_FLOW_WEBGL_SHIFT_MAX_M,
      );
      webglBytes[w4 + 3] = encodeUnitU8(ring1F32[c4 + 3]);
    }
  }
}

export function sampleTwoRingClipmap(
  lonRad: number,
  latRad: number,
  ring0Width: number,
  ring0Height: number,
  ring0F32: Float32Array,
  ring1Ready: boolean,
  ring1Size: number,
  ring1WestRad: number,
  ring1SouthRad: number,
  ring1InvSpanLon: number,
  ring1InvSpanLat: number,
  ring1F32: Float32Array,
  out: HydroFlowSampleLike,
): HydroFlowSampleLike {
  const u0 = ((wrapLonRad(lonRad) + Math.PI) / TWO_PI) * ring0Width - 0.5;
  const v0 =
    ((clamp(latRad, -HALF_PI, HALF_PI) + HALF_PI) / Math.PI) * ring0Height -
    0.5;
  const x0 = ((Math.floor(u0) % ring0Width) + ring0Width) % ring0Width;
  const x1 = (x0 + 1) % ring0Width;
  const y0 = clamp(Math.floor(v0), 0, ring0Height - 1);
  const y1 = clamp(y0 + 1, 0, ring0Height - 1);
  const fx0 = u0 - Math.floor(u0);
  const fy0 = clamp(v0 - y0, 0.0, 1.0);
  const w00 = (1.0 - fx0) * (1.0 - fy0);
  const w10 = fx0 * (1.0 - fy0);
  const w01 = (1.0 - fx0) * fy0;
  const w11 = fx0 * fy0;
  const i00 = (y0 * ring0Width + x0) * 4;
  const i10 = (y0 * ring0Width + x1) * 4;
  const i01 = (y1 * ring0Width + x0) * 4;
  const i11 = (y1 * ring0Width + x1) * 4;
  out.uMps =
    ring0F32[i00] * w00 +
    ring0F32[i10] * w10 +
    ring0F32[i01] * w01 +
    ring0F32[i11] * w11;
  out.vMps =
    ring0F32[i00 + 1] * w00 +
    ring0F32[i10 + 1] * w10 +
    ring0F32[i01 + 1] * w01 +
    ring0F32[i11 + 1] * w11;
  out.surfaceShiftM =
    ring0F32[i00 + 2] * w00 +
    ring0F32[i10 + 2] * w10 +
    ring0F32[i01 + 2] * w01 +
    ring0F32[i11 + 2] * w11;
  out.turbulence =
    ring0F32[i00 + 3] * w00 +
    ring0F32[i10 + 3] * w10 +
    ring0F32[i01 + 3] * w01 +
    ring0F32[i11 + 3] * w11;

  if (!ring1Ready || ring1InvSpanLon <= 0.0) {
    return out;
  }

  const lx = wrapLonRad(lonRad - ring1WestRad) * ring1InvSpanLon;
  const ly = (latRad - ring1SouthRad) * ring1InvSpanLat;
  if (lx <= 0.0 || lx >= 1.0 || ly <= 0.0 || ly >= 1.0) {
    return out;
  }

  const edgeDist = Math.min(Math.min(lx, 1.0 - lx), Math.min(ly, 1.0 - ly));
  const t = clamp(edgeDist / 0.15, 0.0, 1.0);
  const w1 = t * t * (3.0 - 2.0 * t);

  const u1c = lx * ring1Size - 0.5;
  const v1c = ly * ring1Size - 0.5;
  const rx0 = clamp(Math.floor(u1c), 0, ring1Size - 1);
  const rx1 = clamp(rx0 + 1, 0, ring1Size - 1);
  const ry0 = clamp(Math.floor(v1c), 0, ring1Size - 1);
  const ry1 = clamp(ry0 + 1, 0, ring1Size - 1);
  const fx1 = clamp(u1c - rx0, 0.0, 1.0);
  const fy1 = clamp(v1c - ry0, 0.0, 1.0);
  const b00 = (1.0 - fx1) * (1.0 - fy1);
  const b10 = fx1 * (1.0 - fy1);
  const b01 = (1.0 - fx1) * fy1;
  const b11 = fx1 * fy1;
  const j00 = (ry0 * ring1Size + rx0) * 4;
  const j10 = (ry0 * ring1Size + rx1) * 4;
  const j01 = (ry1 * ring1Size + rx0) * 4;
  const j11 = (ry1 * ring1Size + rx1) * 4;

  const u1 =
    ring1F32[j00] * b00 +
    ring1F32[j10] * b10 +
    ring1F32[j01] * b01 +
    ring1F32[j11] * b11;
  const v1 =
    ring1F32[j00 + 1] * b00 +
    ring1F32[j10 + 1] * b10 +
    ring1F32[j01 + 1] * b01 +
    ring1F32[j11 + 1] * b11;
  const e1 =
    ring1F32[j00 + 2] * b00 +
    ring1F32[j10 + 2] * b10 +
    ring1F32[j01 + 2] * b01 +
    ring1F32[j11 + 2] * b11;
  const t1 =
    ring1F32[j00 + 3] * b00 +
    ring1F32[j10 + 3] * b10 +
    ring1F32[j01 + 3] * b01 +
    ring1F32[j11 + 3] * b11;

  out.uMps = out.uMps + (u1 - out.uMps) * w1;
  out.vMps = out.vMps + (v1 - out.vMps) * w1;
  out.surfaceShiftM = out.surfaceShiftM + (e1 - out.surfaceShiftM) * w1;
  out.turbulence = out.turbulence + (t1 - out.turbulence) * w1;
  return out;
}

/**
 * Populates Ring 0 static trigonometric LUTs once at construction time so
 * per-frame global refreshes avoid redundant `Math.sin`/`Math.cos` calls.
 */
export function populateRing0TrigLuts(
  w0: number,
  h0: number,
  cosLon: Float64Array,
  sinLon: Float64Array,
  cosLat: Float64Array,
  sinLat: Float64Array,
  cosLatSafe: Float64Array,
): void {
  for (let x = 0; x < w0; x++) {
    const lonR = -Math.PI + ((x + 0.5) / w0) * TWO_PI;
    cosLon[x] = Math.cos(lonR);
    sinLon[x] = Math.sin(lonR);
  }
  for (let y = 0; y < h0; y++) {
    const latR = clamp(
      -HALF_PI + ((y + 0.5) / h0) * Math.PI,
      -HALF_PI + 1.0e-4,
      HALF_PI - 1.0e-4,
    );
    const c = Math.cos(latR);
    cosLat[y] = c;
    sinLat[y] = Math.sin(latR);
    cosLatSafe[y] = Math.max(0.15, c);
  }
}

/**
 * Populates Ring 1 longitude trig LUTs and cached static procedural ocean
 * circulation prior whenever Ring 1 recenters.
 */
export function populateRing1BasePrior(
  n1: number,
  westRad: number,
  southRad: number,
  spanLon: number,
  spanLat: number,
  cosLon1: Float64Array,
  sinLon1: Float64Array,
  r1Base: Float32Array,
  scratch: FlowSampleResult,
): void {
  for (let x = 0; x < n1; x++) {
    const lonR = wrapLonRad(westRad + ((x + 0.5) / n1) * spanLon);
    cosLon1[x] = Math.cos(lonR);
    sinLon1[x] = Math.sin(lonR);
  }
  for (let y = 0; y < n1; y++) {
    const latR = clamp(
      southRad + ((y + 0.5) / n1) * spanLat,
      -HALF_PI + 1.0e-4,
      HALF_PI - 1.0e-4,
    );
    const rowOff = y * n1;
    for (let x = 0; x < n1; x++) {
      const lonR = wrapLonRad(westRad + ((x + 0.5) / n1) * spanLon);
      evaluateProceduralOceanCurrent(lonR, latR, scratch);
      const o4 = (rowOff + x) * 4;
      r1Base[o4] = scratch.uMps;
      r1Base[o4 + 1] = scratch.vMps;
      r1Base[o4 + 2] = scratch.turbulence;
      r1Base[o4 + 3] = scratch.tidalWeight;
    }
  }
}

/**
 * Evaluates combined `(uSea, vSea, etaSurface, turbulence)` at a geographic
 * point and scene clock without heap allocation, gating tides strictly on
 * connected ocean-basin membership (`OBT1`).
 */
export function evaluateHydroPointFast(
  archiveCache: HydroFlowArchiveCache,
  tideElevationAtlas: TideConstituentGrid | null,
  tideCurrentUAtlas: TideConstituentGrid | null,
  tideCurrentVAtlas: TideConstituentGrid | null,
  lonRad: number,
  latRad: number,
  cosLon: number,
  sinLon: number,
  cosLat: number,
  sinLat: number,
  cosLatSafe: number,
  time: JulianDate | undefined,
  seasonPhase01: number,
  tideEnabled: boolean,
  tideExaggeration: number,
  tideFrame: EquilibriumTideFrame,
  hasHarmonicSources: boolean,
  hasStreamedFlow: boolean,
  ring0Base: Float32Array | null,
  ring0BaseOffset: number,
  obt: OceanBasinTensorSet | null,
  scratchFlow: FlowSampleResult,
  scratchTide: AnalyticTideSample,
  out: {
    uMps: number;
    vMps: number;
    surfaceShiftM: number;
    turbulence: number;
  },
): void {
  let u: number;
  let v: number;
  let turb: number;
  let tidalWeight: number;

  if (
    hasStreamedFlow &&
    archiveCache.lookupStreamedFlow(lonRad, latRad, seasonPhase01, scratchFlow)
  ) {
    u = scratchFlow.uMps;
    v = scratchFlow.vMps;
    turb = scratchFlow.turbulence;
    tidalWeight = scratchFlow.tidalWeight;
  } else if (ring0Base !== null) {
    u = ring0Base[ring0BaseOffset];
    v = ring0Base[ring0BaseOffset + 1];
    turb = ring0Base[ring0BaseOffset + 2];
    tidalWeight = ring0Base[ring0BaseOffset + 3];
  } else {
    evaluateProceduralOceanCurrent(lonRad, latRad, scratchFlow);
    u = scratchFlow.uMps;
    v = scratchFlow.vMps;
    turb = scratchFlow.turbulence;
    tidalWeight = scratchFlow.tidalWeight;
  }

  let eta = 0.0;
  let oceanBasinMask = 1.0;
  if (obt !== null) {
    const mem01 =
      ((sampleOceanBasinFastPacked(obt, lonRad, latRad) >>> 16) & 0xff) / 255.0;
    oceanBasinMask =
      mem01 < 0.05 ? 0.0 : clamp((mem01 - 0.05) / 0.45, 0.0, 1.0);
  }
  if (tideEnabled && tideFrame.valid && oceanBasinMask > 0.0) {
    let etaSample = NaN;
    let uTide = NaN;
    let vTide = NaN;

    if (hasHarmonicSources && defined(time)) {
      const lonDeg = lonRad * RAD_TO_DEG;
      const latDeg = latRad * RAD_TO_DEG;
      const tideTile = archiveCache.lookupStreamedTideTile(lonRad, latRad);
      etaSample = archiveCache.sampleHarmonicGrid(
        tideTile?.etaGrid ?? tideElevationAtlas,
        lonDeg,
        latDeg,
        time,
      );
      uTide = archiveCache.sampleHarmonicGrid(
        tideTile?.uGrid ?? tideCurrentUAtlas,
        lonDeg,
        latDeg,
        time,
      );
      vTide = archiveCache.sampleHarmonicGrid(
        tideTile?.vGrid ?? tideCurrentVAtlas,
        lonDeg,
        latDeg,
        time,
      );
    }

    if (
      !Number.isFinite(etaSample) ||
      !Number.isFinite(uTide) ||
      !Number.isFinite(vTide)
    ) {
      evaluateAnalyticEquilibriumTide(
        tideFrame,
        cosLat,
        sinLat,
        cosLon,
        sinLon,
        scratchTide,
      );
      if (!Number.isFinite(etaSample)) {
        etaSample = scratchTide.etaM;
      }
      const barotropicGain = 0.55 * tidalWeight;
      if (!Number.isFinite(uTide)) {
        uTide = clamp(
          (-scratchTide.dEtaDLon / cosLatSafe) * barotropicGain,
          -1.5,
          1.5,
        );
      }
      if (!Number.isFinite(vTide)) {
        vTide = clamp(-scratchTide.dEtaDLat * barotropicGain, -1.5, 1.5);
      }
    }

    const tideGain = tideExaggeration * oceanBasinMask;
    eta = etaSample * tideGain;
    u += uTide * tideGain;
    v += vTide * tideGain;
    const tideSpeed = Math.hypot(
      uTide * oceanBasinMask,
      vTide * oceanBasinMask,
    );
    turb = clamp(turb + tideSpeed * 0.28, 0.0, 1.0);
  }

  out.uMps = u;
  out.vMps = v;
  out.surfaceShiftM = eta;
  out.turbulence = turb;
}
