import type {
  DecodedEnvironmentalState,
  EnvironmentalTensorSet,
} from "./Weather/EnvironmentalTensorMap.ts";
import {
  WEATHER_MAP_TEX_HEIGHT,
  WEATHER_MAP_TEX_WIDTH,
  weatherUVFromLonLat,
} from "./Weather/WeatherMapSeam.ts";
import { evaluateWeatherColumnCoupling } from "./Weather/WeatherColumnCoupler.ts";
import type { ResolvedRegionalBracket } from "./Weather/WeatherRegionalResidency.ts";
import type { WeatherField } from "./Weather/WeatherTypes.ts";

/**
 * Backend-agnostic atmospheric-to-ocean coupler linking the `1440x721`
 * equirectangular weather map (`weatherTex`) and environmental tensor sets to
 * sea-state spectrum parameters, rain-squall capillary damping, a dynamic `4x4`
 * octahedral sky-cloud reflection probe, and nocturnal star-glint gating.
 *
 * @module SynopticOceanCoupler
 */

const EARTH_R = 6371008.8;
const STD_HPA = 1013.25;
const GRAV = 9.80665;
const TWO_PI = 2.0 * Math.PI;
const HALF_PI = 0.5 * Math.PI;

export interface SynopticWeatherProviderLike {
  getEnvironmentalTensors?: () => EnvironmentalTensorSet | null | undefined;
  getPackedTexture?: (
    texW: number,
    texH: number,
  ) => Uint8Array | null | undefined;
  getField?: () => WeatherField | null | undefined;
  getRegionalBracket?: () => ResolvedRegionalBracket | null | undefined;
}

export interface PackedWeatherTextureSource {
  readonly width?: number;
  readonly height?: number;
  readonly weatherRgba: Uint8Array;
}

export type SynopticOceanSource =
  | SynopticWeatherProviderLike
  | EnvironmentalTensorSet
  | WeatherField
  | PackedWeatherTextureSource
  | DecodedEnvironmentalState;

export interface SynopticOceanOptions {
  readonly baseDirectionalSpreadExponent?: number;
  readonly minFetchMeters?: number;
  readonly maxFetchMeters?: number;
}

export interface SynopticOceanState {
  readonly longitudeRad: number;
  readonly latitudeRad: number;
  readonly windU: number;
  readonly windV: number;
  readonly windSpeed: number;
  readonly windHeadingRad: number;
  readonly windDirX: number;
  readonly windDirZ: number;
  readonly pressureHpa: number;
  readonly pressureGradientHpaPer100Km: number;
  readonly stormSurgeMeters: number;
  readonly cloudCoverage: number;
  readonly precipitationRate: number;
  readonly gustVariance: number;
  readonly effectiveDirectionalSpreadExponent: number;
  readonly gustFoamMultiplier: number;
  readonly jonswapFetchMeters: number;
  readonly jonswapGamma: number;
  readonly smallWaveMultiplier: number;
  readonly rainSurfaceRoughnessBoost: number;
  readonly cloudTransmittance: number;
}

export interface OctSkyProbeParams {
  readonly sunSinAltitude: number;
  readonly sunEast?: number;
  readonly sunNorth?: number;
  readonly cloudCoverage?: number;
  readonly precipitationRate?: number;
  readonly stormOpticalDepth?: number;
  readonly enabled?: boolean;
}

export interface DynamicCloudSkyOctProbe {
  readonly weights: Float32Array;
  readonly zenithTint: readonly [number, number, number];
  readonly horizonTint: readonly [number, number, number];
  readonly cloudCoverage: number;
  readonly cloudTransmittance: number;
  readonly blendWeight: number;
}

export interface NocturnalStarGlintParams {
  readonly celestialReflection: boolean;
  readonly sunSinAltitude: number;
  readonly cloudCoverage?: number;
  readonly cloudTransmittance?: number;
  readonly baseRoughness?: number;
  readonly windSpeed?: number;
  readonly gustVariance?: number;
  readonly rainSplashRoughnessBoost?: number;
  readonly icrfToFixed?: ArrayLike<number> | null;
  readonly julianDate?: {
    readonly dayNumber: number;
    readonly secondsOfDay: number;
  } | null;
  readonly siderealPhaseRad?: number;
}

export interface NocturnalStarGlintControl {
  readonly intensity: number;
  readonly siderealPhaseRad: number;
  readonly nightGate: number;
  readonly roughnessGate: number;
  readonly cloudClearGate: number;
}

type RawSample = [number, number, number, number, number];
type Vec2 = { readonly x: number; readonly y: number };
type Vec3 = { readonly x: number; readonly y: number; readonly z: number };

const clamp = (v: number, lo: number, hi: number): number =>
  v < lo ? lo : v > hi ? hi : v;
const clamp01 = (v: number): number => (v < 0.0 ? 0.0 : v > 1.0 ? 1.0 : v);
const mix = (a: number, b: number, t: number): number => a + (b - a) * t;

function smoothstep(e0: number, e1: number, x: number): number {
  if (e0 === e1) {
    return x < e0 ? 0.0 : 1.0;
  }
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3.0 - 2.0 * t);
}

/** Wraps an arbitrary longitude in radians periodically onto `[-pi, pi)`. */
export function wrapLongitudeRad(lonRad: number): number {
  if (!Number.isFinite(lonRad)) {
    return 0.0;
  }
  const s = lonRad + Math.PI;
  return s - Math.floor(s / TWO_PI) * TWO_PI - Math.PI;
}

function sampleRgba(
  rgba: Uint8Array,
  w: number,
  h: number,
  lonLat: [number, number],
): [number, number, number, number] {
  const [u0, v0] = weatherUVFromLonLat(
    wrapLongitudeRad(lonLat[0]),
    clamp(lonLat[1], -HALF_PI, HALF_PI),
  );
  const fx = (u0 - Math.floor(u0)) * w - 0.5;
  const fy = clamp(clamp01(v0) * h - 0.5, 0.0, h - 1.0);
  const x0 = ((Math.floor(fx) % w) + w) % w;
  const x1 = (x0 + 1) % w;
  const y0 = Math.floor(fy);
  const y1 = Math.min(y0 + 1, h - 1);
  const wx = fx - Math.floor(fx);
  const wy = fy - y0;
  const a = (y0 * w + x0) * 4;
  const b = (y0 * w + x1) * 4;
  const c = (y1 * w + x0) * 4;
  const d = (y1 * w + x1) * 4;
  const ch = (k: number): number =>
    (rgba[a + k] * (1.0 - wx) + rgba[b + k] * wx) * (1.0 - wy) +
    (rgba[c + k] * (1.0 - wx) + rgba[d + k] * wx) * wy;
  return [ch(0), ch(1), ch(2), ch(3)];
}

function sampleTensor(
  t: EnvironmentalTensorSet,
  lon: number,
  lat: number,
): RawSample {
  if (typeof t.sample === "function") {
    const s = t.sample(lon, lat);
    const c = clamp01(s.cloudCoverage);
    return [s.windU, s.windV, s.pressureHpa, c, clamp01(s.precipitationRate)];
  }
  const { width: w, height: h, atmosphericBytes: ab, marineBytes: mb } = t;
  const [ra, ga, ba] = sampleRgba(ab, w, h, [lon, lat]);
  const [rm, , , am] = sampleRgba(mb, w, h, [lon, lat]);
  const u = (ra / 255.0) * 120.0 - 60.0;
  const v = (ga / 255.0) * 120.0 - 60.0;
  const p = STD_HPA + ((ba / 255.0) * 150.0 - 100.0);
  return [u, v, p, clamp01(rm / 255.0), clamp01(am / 255.0)];
}

function sampleField(f: WeatherField, lonR: number, latR: number): RawSample {
  if (f.environmentalTensors) {
    return sampleTensor(f.environmentalTensors, lonR, latR);
  }
  const lon = wrapLongitudeRad(lonR);
  const lat = clamp(latR, -HALF_PI, HALF_PI);
  const b = f.bounds;
  const span0 = b.east >= b.west ? b.east - b.west : TWO_PI - (b.west - b.east);
  const spanLon = Math.max(span0, 1.0e-6);
  const spanLat = Math.max(b.north - b.south, 1.0e-6);
  const wrapLon = Math.abs(spanLon - TWO_PI) < 1.0e-3;
  const rawU = (lon >= b.west ? lon - b.west : lon + TWO_PI - b.west) / spanLon;
  const uN = wrapLon ? rawU - Math.floor(rawU) : clamp01(rawU);
  const vN = clamp01((b.north - lat) / spanLat);
  const w = f.gridWidth;
  const h = f.gridHeight;
  const fx = uN * Math.max(w - 1, 1);
  const fy = vN * Math.max(h - 1, 1);
  const x0 = Math.floor(fx);
  const x1 = wrapLon ? (x0 + 1) % w : Math.min(x0 + 1, Math.max(w - 1, 1));
  const y0 = Math.floor(fy);
  const y1 = Math.min(y0 + 1, Math.max(h - 1, 1));
  const wx = fx - x0;
  const wy = fy - y0;
  const grid = (arr: Float32Array | undefined, fb: number): number => {
    if (!arr || arr.length < w * h) {
      return fb;
    }
    const at = (i: number): number => (Number.isFinite(arr[i]) ? arr[i] : fb);
    const top = at(y0 * w + x0) * (1.0 - wx) + at(y0 * w + x1) * wx;
    const bot = at(y1 * w + x0) * (1.0 - wx) + at(y1 * w + x1) * wx;
    return top * (1.0 - wy) + bot * wy;
  };
  const cov = clamp01(grid(f.coverage, 0.0));
  const dens = clamp01(grid(f.densityBias, 0.5));
  const rain = clamp01(
    smoothstep(0.55, 0.95, cov) * clamp01((dens - 0.35) * 1.5),
  );
  const spd = 4.5 + 16.0 * cov * (0.45 + 0.55 * dens);
  const hdg = wrapLongitudeRad(0.25 * Math.sin(lat * 2.0));
  const p = STD_HPA - 28.0 * cov * dens;
  return [spd * Math.cos(hdg), spd * Math.sin(hdg), p, cov, rain];
}

/** Evaluates coupled synoptic wind, gust variance, fetch/gamma, and rain capillary damping. */
export function evaluateSynopticOceanState(
  source: SynopticOceanSource,
  longitudeRad: number,
  latitudeRad: number,
  options?: SynopticOceanOptions,
): SynopticOceanState {
  const lon = wrapLongitudeRad(longitudeRad);
  const lat0 = Number.isFinite(latitudeRad) ? latitudeRad : 0.0;
  const lat = clamp(lat0, -HALF_PI, HALF_PI);
  let tensors: EnvironmentalTensorSet | null = null;
  let rgba: Uint8Array | null = null;
  let texW = WEATHER_MAP_TEX_WIDTH;
  let texH = WEATHER_MAP_TEX_HEIGHT;
  let field: WeatherField | null = null;
  let direct: DecodedEnvironmentalState | null = null;
  let regionalBracket: ResolvedRegionalBracket | null = null;

  const cT = source as Partial<EnvironmentalTensorSet>;
  const cD = source as Partial<DecodedEnvironmentalState>;
  const cP = source as Partial<PackedWeatherTextureSource>;
  const cF = source as Partial<WeatherField>;
  const isT =
    cT.atmosphericBytes instanceof Uint8Array &&
    cT.marineBytes instanceof Uint8Array;
  const isD =
    typeof cD.windU === "number" && typeof cD.pressureHpa === "number";
  const isF =
    cF.coverage instanceof Float32Array && typeof cF.gridWidth === "number";
  if (isT) {
    tensors = source as EnvironmentalTensorSet;
  } else if (isD) {
    direct = source as DecodedEnvironmentalState;
  } else if (cP.weatherRgba instanceof Uint8Array) {
    rgba = cP.weatherRgba;
    texW = cP.width ?? WEATHER_MAP_TEX_WIDTH;
    texH = cP.height ?? WEATHER_MAP_TEX_HEIGHT;
  } else if (isF) {
    field = source as WeatherField;
    tensors = field.environmentalTensors ?? null;
  } else {
    const prov = source as SynopticWeatherProviderLike;
    tensors = prov.getEnvironmentalTensors?.() ?? null;
    regionalBracket = prov.getRegionalBracket?.() ?? null;
    const bytes = prov.getPackedTexture?.(texW, texH);
    if (bytes instanceof Uint8Array) {
      rgba = bytes;
    }
    if (tensors === null && rgba === null) {
      field = prov.getField?.() ?? null;
    }
  }

  const hasRgba = rgba !== null && rgba.byteLength >= texW * texH * 4;
  const applyRegional = (
    base: RawSample,
    qLon: number,
    qLat: number,
  ): RawSample => {
    if (!regionalBracket) {
      return base;
    }
    const coupled = evaluateWeatherColumnCoupling({
      longitudeRad: qLon,
      latitudeRad: qLat,
      bracket: regionalBracket,
    });
    const w = coupled.regionalBlendWeight;
    if (!coupled.active || w <= 1.0e-5) {
      return base;
    }
    const regRain = clamp01(coupled.precipitationRateMmHr / 25.0);
    const regP =
      STD_HPA -
      18.0 * coupled.coverage -
      14.0 * regRain -
      0.35 * coupled.windSpeed10;
    return [
      mix(base[0], coupled.windU10, w),
      mix(base[1], coupled.windV10, w),
      mix(base[2], regP, w),
      mix(base[3], coupled.coverage, w),
      mix(base[4], regRain, w),
    ];
  };
  const sampleAt = (qLon: number, qLat: number): RawSample => {
    if (tensors !== null) {
      const s = sampleTensor(tensors, qLon, qLat);
      if (hasRgba && rgba !== null) {
        s[3] = clamp01(sampleRgba(rgba, texW, texH, [qLon, qLat])[0] / 255.0);
      }
      return applyRegional(s, qLon, qLat);
    }
    if (direct !== null) {
      const dc = clamp01(direct.cloudCoverage);
      const dr = clamp01(direct.precipitationRate);
      return applyRegional(
        [direct.windU, direct.windV, direct.pressureHpa, dc, dr],
        qLon,
        qLat,
      );
    }
    if (hasRgba && rgba !== null) {
      const [r, , b, a] = sampleRgba(rgba, texW, texH, [qLon, qLat]);
      const cov = clamp01(r / 255.0);
      const dens = clamp01(a / 255.0);
      const rain = clamp01(
        smoothstep(0.58, 0.95, cov) * clamp01((dens - 0.5) * 2.0),
      );
      const storm = cov * (0.45 + 0.55 * clamp01(1.0 - b / 255.0));
      const spd = 4.0 + 18.0 * storm + 6.0 * rain;
      const hdg = wrapLongitudeRad(0.35 * Math.cos(qLat));
      const p = STD_HPA - 32.0 * storm - 10.0 * rain;
      return applyRegional(
        [spd * Math.cos(hdg), spd * Math.sin(hdg), p, cov, rain],
        qLon,
        qLat,
      );
    }
    if (field !== null) {
      return applyRegional(sampleField(field, qLon, qLat), qLon, qLat);
    }
    return applyRegional([6.0, 0.0, STD_HPA, 0.0, 0.0], qLon, qLat);
  };

  const [windU, windV, pressureHpa, cloudCoverage, precipitationRate] =
    sampleAt(lon, lat);
  const windSpeed = Math.hypot(windU, windV);
  const windHeadingRad = windSpeed > 1.0e-5 ? Math.atan2(windV, windU) : 0.0;
  let pGrad = 0.0;
  let wShear = 0.0;
  if (direct === null) {
    const dLat = 0.008726646259971648;
    const cosL = Math.max(Math.cos(Math.abs(lat)), 0.08);
    const dLon = Math.min(0.25 * Math.PI, dLat / cosL);
    const latN = clamp(lat + dLat, -HALF_PI, HALF_PI);
    const latS = clamp(lat - dLat, -HALF_PI, HALF_PI);
    const east = sampleAt(wrapLongitudeRad(lon + dLon), lat);
    const west = sampleAt(wrapLongitudeRad(lon - dLon), lat);
    const north = sampleAt(lon, latN);
    const south = sampleAt(lon, latS);
    const dxM = Math.max(EARTH_R * cosL * (2.0 * dLon), 1000.0);
    const dyM = Math.max(EARTH_R * Math.abs(latN - latS), 1000.0);
    const dPdx = ((east[2] - west[2]) / dxM) * 1.0e5;
    const dPdy = ((north[2] - south[2]) / dyM) * 1.0e5;
    pGrad = Math.hypot(dPdx, dPdy);
    const dUdx = ((east[0] - west[0]) / dxM) * 1.0e5;
    const dVdy = ((north[1] - south[1]) / dyM) * 1.0e5;
    wShear = Math.hypot(dUdx, dVdy);
  }

  const gDrive = clamp01(pGrad / 4.2);
  const cDrive = clamp01(Math.max(0.0, STD_HPA - pressureHpa) / 42.0);
  const sDrive = clamp01(wShear / 14.0);
  const rDrive = clamp01(precipitationRate);
  const gust = clamp01(
    0.42 * gDrive + 0.33 * cDrive + 0.13 * sDrive + 0.12 * rDrive,
  );
  const baseExp = clamp(
    options?.baseDirectionalSpreadExponent ?? 12.0,
    2.0,
    32.0,
  );
  const spreadExp = clamp(mix(baseExp, 4.0, gust), 2.0, 32.0);
  const minF = Math.max(5000.0, options?.minFetchMeters ?? 25000.0);
  const maxF = Math.max(minF + 1000.0, options?.maxFetchMeters ?? 420000.0);
  const u2 = windSpeed * windSpeed;
  const eqF = Math.min(maxF, 32000.0 + (u2 * 950.0) / GRAV);
  const curv = 1.0 - 0.68 * clamp01(0.6 * gDrive + 0.4 * cDrive);
  const fetchM = clamp(eqF * curv, minF, maxF);
  const age = clamp01((GRAV * fetchM) / (Math.max(u2, 4.0) * 14000.0));
  const gamma = clamp(mix(3.3 + 2.1 * gust, 1.25 + 1.15 * gust, age), 1.0, 5.5);
  const capDamp = clamp(Math.exp(-1.72 * rDrive), 0.18, 1.0);
  const rainRough = clamp(0.08 * (1.0 - Math.exp(-2.4 * rDrive)), 0.0, 0.08);
  const tau = cloudCoverage * (1.35 + 1.45 * rDrive);

  return {
    longitudeRad: lon,
    latitudeRad: lat,
    windU,
    windV,
    windSpeed,
    windHeadingRad,
    windDirX: Math.cos(windHeadingRad),
    windDirZ: Math.sin(windHeadingRad),
    pressureHpa,
    pressureGradientHpaPer100Km: pGrad,
    stormSurgeMeters: (STD_HPA - pressureHpa) * 0.01,
    cloudCoverage,
    precipitationRate,
    gustVariance: gust,
    effectiveDirectionalSpreadExponent: spreadExp,
    gustFoamMultiplier: 1.0 + 0.85 * gust,
    jonswapFetchMeters: fetchM,
    jonswapGamma: gamma,
    smallWaveMultiplier: capDamp,
    rainSurfaceRoughnessBoost: rainRough,
    cloudTransmittance: clamp(Math.max(Math.exp(-tau), 0.12), 0.12, 1.0),
  };
}

/** Projects an ENU direction (`x = east`, `y = north`, `z = up`) onto `[-1, 1]^2`. */
export function encodeOctahedralDir(dir: Vec3): { x: number; y: number } {
  const len = Math.hypot(dir.x, dir.y, dir.z);
  const dx = len > 1.0e-12 ? dir.x / len : 0.0;
  const dy = len > 1.0e-12 ? dir.y / len : 0.0;
  const dz = len > 1.0e-12 ? dir.z / len : 1.0;
  const inv =
    1.0 / Math.max(Math.abs(dx) + Math.abs(dy) + Math.abs(dz), 1.0e-12);
  let ox = dx * inv;
  let oy = dy * inv;
  if (dz < 0.0) {
    const fx = (1.0 - Math.abs(oy)) * (ox >= 0.0 ? 1.0 : -1.0);
    const fy = (1.0 - Math.abs(ox)) * (oy >= 0.0 ? 1.0 : -1.0);
    ox = fx;
    oy = fy;
  }
  return { x: clamp(ox, -1.0, 1.0), y: clamp(oy, -1.0, 1.0) };
}

/** Unprojects octahedral UV `[-1, 1]^2` back to a unit ENU direction vector. */
export function decodeOctahedralUV(uv: Vec2): {
  x: number;
  y: number;
  z: number;
} {
  const ux = clamp(uv.x, -1.0, 1.0);
  const uy = clamp(uv.y, -1.0, 1.0);
  const z = 1.0 - Math.abs(ux) - Math.abs(uy);
  const x = z < 0.0 ? (1.0 - Math.abs(uy)) * (ux >= 0.0 ? 1.0 : -1.0) : ux;
  const y = z < 0.0 ? (1.0 - Math.abs(ux)) * (uy >= 0.0 ? 1.0 : -1.0) : uy;
  const len = Math.hypot(x, y, z);
  return len > 1.0e-12
    ? { x: x / len, y: y / len, z: z / len }
    : { x: 0.0, y: 0.0, z: 1.0 };
}

/** Builds a zero-pass `4x4` octahedral sky-cloud probe and zenith/horizon tints. */
export function evaluateDynamicCloudSkyOctProbe(
  p: OctSkyProbeParams,
): DynamicCloudSkyOctProbe {
  const sunSin = clamp(p.sunSinAltitude, -1.0, 1.0);
  const cov = clamp01(p.cloudCoverage ?? 0.0);
  const rain = clamp01(p.precipitationRate ?? 0.0);
  const tau = Math.max(0.0, p.stormOpticalDepth ?? cov * (1.5 + 1.6 * rain));
  const cTrans = clamp(Math.max(Math.exp(-tau), 0.12), 0.12, 1.0);

  const hNorm = Math.sqrt(Math.max(0.0, 1.0 - sunSin * sunSin));
  const rE = p.sunEast ?? hNorm;
  const rN = p.sunNorth ?? 0.0;
  const hMag = Math.hypot(rE, rN);
  const sunE = hMag > 1.0e-6 ? (rE / hMag) * hNorm : hNorm;
  const sunN = hMag > 1.0e-6 ? (rN / hMag) * hNorm : 0.0;

  const day = smoothstep(-0.08, 0.22, sunSin);
  const twi =
    smoothstep(-0.14, -0.01, sunSin) * (1.0 - smoothstep(0.04, 0.24, sunSin));
  const dark = mix(1.0, 0.34, cov * (0.65 + 0.35 * rain));
  const drv = (w: number): number => Math.max(day, twi * w);
  const zC = (0.018 + 0.52 * day + 0.24 * twi) * dark;
  const hC = (0.025 + 0.58 * day + 0.34 * twi) * mix(1.0, 0.42, cov * 0.85);
  const sky = (n: number, t: number, d: number, w: number): number =>
    mix(n, mix(t, d, day), drv(w));

  const zenithTint: [number, number, number] = [
    mix(sky(0.012, 0.18, 0.16, 0.65), zC * mix(0.92, 1.12, twi), cov * 0.85),
    mix(sky(0.022, 0.24, 0.42, 0.55), zC * mix(0.96, 0.86, twi), cov * 0.85),
    mix(sky(0.052, 0.48, 0.86, 0.72), zC * mix(1.04, 0.78, twi), cov * 0.85),
  ];
  const horizonTint: [number, number, number] = [
    mix(sky(0.024, 0.92, 0.56, 1.0), hC * mix(0.95, 1.24, twi), cov * 0.8),
    mix(sky(0.038, 0.52, 0.72, 0.85), hC * mix(0.98, 0.88, twi), cov * 0.8),
    mix(sky(0.072, 0.36, 0.92, 0.65), hC * mix(1.04, 0.74, twi), cov * 0.8),
  ];

  const weights = new Float32Array(16);
  const cs = [-0.75, -0.25, 0.25, 0.75];
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      const dec = decodeOctahedralUV({ x: cs[c], y: cs[r] });
      const zUp = Math.max(dec.z, 0.04);
      const inv = 1.0 / Math.hypot(dec.x, dec.y, zUp);
      const cosS = clamp(
        (dec.x * sunE + dec.y * sunN + zUp * sunSin) * inv,
        -1.0,
        1.0,
      );
      const ray = 0.72 + 0.46 * Math.pow(1.0 - zUp * inv, 1.6);
      const halo =
        Math.pow(Math.max(cosS, 0.0), 5.0) * (0.85 * day + 1.05 * twi) * cTrans;
      const bnc =
        cov * (1.0 - cov * 0.55) * Math.max(cosS * 0.5 + 0.5, 0.0) * 0.28 * day;
      weights[r * 4 + c] = clamp(
        mix(0.18, 1.0, drv(0.62)) * ray * dark + halo + bnc,
        0.04,
        2.5,
      );
    }
  }

  const active = p.enabled ?? true;
  return {
    weights,
    zenithTint,
    horizonTint,
    cloudCoverage: cov,
    cloudTransmittance: cTrans,
    blendWeight: active ? clamp01(0.32 + 0.58 * cov) : 0.0,
  };
}

/** Resolves nocturnal star-field glint intensity and Earth sidereal rotation phase. */
export function resolveNocturnalStarGlintControl(
  p: NocturnalStarGlintParams,
): NocturnalStarGlintControl {
  if (p.celestialReflection !== true) {
    return {
      intensity: 0,
      siderealPhaseRad: 0,
      nightGate: 0,
      roughnessGate: 0,
      cloudClearGate: 1,
    };
  }
  let phase = 0.0;
  const m = p.icrfToFixed;
  const jd = p.julianDate;
  if (m && m.length >= 2 && Number.isFinite(m[0]) && Number.isFinite(m[1])) {
    const raw = Math.atan2(m[1], m[0]);
    phase = raw < 0.0 ? raw + TWO_PI : raw;
  } else if (jd && Number.isFinite(jd.dayNumber)) {
    const sec = Number.isFinite(jd.secondsOfDay) ? jd.secondsOfDay : 0.0;
    const du = jd.dayNumber - 2451545.0 + (sec - 43200.0) / 86400.0;
    const turns = 0.779057273264 + 1.0027378119113546 * du;
    phase = (turns - Math.floor(turns)) * TWO_PI;
  } else if (
    typeof p.siderealPhaseRad === "number" &&
    Number.isFinite(p.siderealPhaseRad)
  ) {
    const turns = p.siderealPhaseRad / TWO_PI;
    phase = (turns - Math.floor(turns)) * TWO_PI;
  }
  const sunSin = clamp(p.sunSinAltitude, -1.0, 1.0);
  const nightGate = 1.0 - smoothstep(-0.18, -0.02, sunSin);
  const cov = clamp01(p.cloudCoverage ?? 0.0);
  const cloudClearGate =
    Math.pow(1.0 - cov, 1.35) * clamp01(p.cloudTransmittance ?? 1.0);
  const baseR = clamp(p.baseRoughness ?? 0.06, 0.02, 1.0);
  const windR = 0.0085 * Math.max((p.windSpeed ?? 4.0) - 2.5, 0.0);
  const gustR = 0.075 * clamp01(p.gustVariance ?? 0.0);
  const rainR = clamp(p.rainSplashRoughnessBoost ?? 0.0, 0.0, 0.08);
  const roughnessGate =
    1.0 -
    smoothstep(0.035, 0.22, clamp(baseR + windR + gustR + rainR, 0.02, 1.0));
  return {
    intensity: nightGate * roughnessGate * cloudClearGate,
    siderealPhaseRad: phase,
    nightGate,
    roughnessGate,
    cloudClearGate,
  };
}

export interface CoastalNightGlowParams {
  sunSinAltitude: number;
  bathymetryDepthMeters?: number;
  enableNightLights?: boolean;
  nightIntensity?: number;
  overrideIntensity?: number;
}

/** Resolves nocturnal coastal city-light reflection intensity over shallow shelf water. */
export function resolveCoastalNightGlowIntensity(
  p: CoastalNightGlowParams,
): number {
  if (
    typeof p.overrideIntensity === "number" &&
    Number.isFinite(p.overrideIntensity)
  ) {
    return clamp(p.overrideIntensity, 0.0, 4.0);
  }
  if (p.enableNightLights === false || p.nightIntensity === 0.0) {
    return 0.0;
  }
  const depth = p.bathymetryDepthMeters;
  if (
    typeof depth !== "number" ||
    !Number.isFinite(depth) ||
    depth < 0.0 ||
    depth >= 120.0
  ) {
    return 0.0;
  }
  const sunSin = clamp(p.sunSinAltitude, -1.0, 1.0);
  const nightGate = 1.0 - smoothstep(-0.14, 0.02, sunSin);
  if (nightGate <= 0.0) {
    return 0.0;
  }
  const coastalShelf = 1.0 - smoothstep(8.0, 120.0, depth);
  const rawScale =
    typeof p.nightIntensity === "number" &&
    Number.isFinite(p.nightIntensity) &&
    p.nightIntensity >= 0.0
      ? p.nightIntensity / 2.5
      : 1.0;
  return clamp(nightGate * coastalShelf * rawScale, 0.0, 4.0);
}
