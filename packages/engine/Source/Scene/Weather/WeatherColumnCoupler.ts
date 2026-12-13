/**
 * Backend-agnostic live column coupler linking regional `[t0, t1]` weather
 * brackets and synoptic environmental tensors to precipitation particle phase
 * and spawn ceiling (`WebGPUWeatherRenderer` + WebGL2 scene weather state),
 * terrain wetness and snow-line (`GlobeSurfaceWeathering`), and storm wind
 * fetch (`SynopticOceanCoupler`).
 *
 * @module Scene/Weather/WeatherColumnCoupler
 */
import type { EnvironmentalTensorSet } from "./EnvironmentalTensorMap.ts";
import {
  evaluateRegionalSectorUV,
  type RegionalWeatherCoverageSlice,
  type ResolvedRegionalBracket,
} from "./WeatherRegionalResidency.ts";

export type CoupledPrecipitationKind = "none" | "rain" | "snow" | "hail";

export interface WeatherColumnCouplingState {
  readonly active: boolean;
  readonly longitudeRad: number;
  readonly latitudeRad: number;
  readonly altitudeMeters: number;
  readonly coverage: number;
  readonly precipitationRateMmHr: number;
  readonly precipitationIntensity: number;
  readonly precipitationKind: CoupledPrecipitationKind;
  readonly weatherTypeIndex: number;
  readonly freezingLevelMeters: number;
  readonly cloudBaseMeters: number;
  readonly spawnCeilingClearanceMeters: number;
  readonly windU10: number;
  readonly windV10: number;
  readonly windSpeed10: number;
  readonly windHeadingRad: number;
  readonly surfaceWetness: number;
  readonly snowCover: number;
  readonly regionalBlendWeight: number;
}

const clamp01 = (v: number): number => (v < 0.0 ? 0.0 : v > 1.0 ? 1.0 : v);
const clamp = (v: number, lo: number, hi: number): number =>
  v < lo ? lo : v > hi ? hi : v;
const mix = (a: number, b: number, t: number): number => a + (b - a) * t;

function sampleSliceBilinear(
  grid: Float32Array | undefined,
  w: number,
  h: number,
  u: number,
  v: number,
  fallback: number,
): number {
  if (!grid || grid.length < w * h || w <= 0 || h <= 0) {
    return fallback;
  }
  const fx = clamp(u * w - 0.5, 0.0, w - 1.0);
  const fy = clamp(v * h - 0.5, 0.0, h - 1.0);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(w - 1, x0 + 1);
  const y1 = Math.min(h - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const a = grid[y0 * w + x0];
  const b = grid[y0 * w + x1];
  const c = grid[y1 * w + x0];
  const d = grid[y1 * w + x1];
  if (
    !Number.isFinite(a) ||
    !Number.isFinite(b) ||
    !Number.isFinite(c) ||
    !Number.isFinite(d)
  ) {
    return Number.isFinite(a) ? a : fallback;
  }
  return (
    (a * (1.0 - tx) + b * tx) * (1.0 - ty) + (c * (1.0 - tx) + d * tx) * ty
  );
}

interface SliceColumnRead {
  readonly validWeight: number;
  readonly coverage: number;
  readonly precipMmHr: number;
  readonly windU10: number;
  readonly windV10: number;
  readonly freezingMeters: number;
  readonly cloudBaseMeters: number;
}

function readRegionalCoverageSlice(
  slice: RegionalWeatherCoverageSlice | undefined,
  lonRad: number,
  latRad: number,
): SliceColumnRead | null {
  if (!slice) {
    return null;
  }
  const uv = evaluateRegionalSectorUV(lonRad, latRad, slice.bounds);
  if (!uv.inside || uv.edgeWeight <= 0.0) {
    return null;
  }
  const w = slice.width;
  const h = slice.height;
  const validity = slice.validity
    ? clamp01(sampleSliceBilinear(slice.validity, w, h, uv.u, uv.v, 0.0))
    : 1.0;
  const validWeight = validity * uv.edgeWeight;
  if (validWeight <= 1.0e-5) {
    return null;
  }
  return {
    validWeight,
    coverage: clamp01(
      sampleSliceBilinear(slice.coverage, w, h, uv.u, uv.v, 0.0),
    ),
    precipMmHr: Math.max(
      0.0,
      sampleSliceBilinear(slice.precipitationMmHr, w, h, uv.u, uv.v, 0.0),
    ),
    windU10: sampleSliceBilinear(slice.windU10, w, h, uv.u, uv.v, 0.0),
    windV10: sampleSliceBilinear(slice.windV10, w, h, uv.u, uv.v, 0.0),
    freezingMeters: sampleSliceBilinear(
      slice.freezingLevelMeters,
      w,
      h,
      uv.u,
      uv.v,
      2800.0,
    ),
    cloudBaseMeters: Math.max(
      100.0,
      sampleSliceBilinear(slice.cloudBaseMeters, w, h, uv.u, uv.v, 1500.0),
    ),
  };
}

/**
 * Evaluates the live time-bracketed atmospheric column at `(longitudeRad,
 * latitudeRad, altitudeMeters)`, combining optional global environmental
 * tensors with `[epoch0, epoch1]` regional weather observations.
 */
export function evaluateWeatherColumnCoupling(params: {
  readonly longitudeRad: number;
  readonly latitudeRad: number;
  readonly altitudeMeters?: number;
  readonly terrainElevationMeters?: number;
  readonly bracket?: ResolvedRegionalBracket | null;
  readonly tensors?: EnvironmentalTensorSet | null;
  readonly defaultCloudBaseMeters?: number;
}): WeatherColumnCouplingState {
  const lonRad = Number.isFinite(params.longitudeRad)
    ? params.longitudeRad
    : 0.0;
  const latRad = Number.isFinite(params.latitudeRad) ? params.latitudeRad : 0.0;
  const altitudeMeters = Number.isFinite(params.altitudeMeters)
    ? params.altitudeMeters!
    : 0.0;
  const terrainMeters = Number.isFinite(params.terrainElevationMeters)
    ? params.terrainElevationMeters!
    : Math.max(0.0, Math.min(altitudeMeters, 4000.0));
  const defaultCloudBase = Math.max(
    100.0,
    params.defaultCloudBaseMeters ?? 1500.0,
  );

  let synCoverage = 0.0;
  let synPrecipMmHr = 0.0;
  let synWindU = 0.0;
  let synWindV = 0.0;
  let synFreezingMeters = 2800.0;
  let hasSynoptic = false;

  if (params.tensors?.sample) {
    const sampled = params.tensors.sample(lonRad, latRad);
    if (sampled) {
      hasSynoptic = true;
      synWindU = sampled.windSpeed * Math.cos(sampled.windHeadingRad);
      synWindV = sampled.windSpeed * Math.sin(sampled.windHeadingRad);
      synPrecipMmHr = Math.max(0.0, sampled.precipitationRate * 25.0);
      synCoverage = clamp01(sampled.precipitationRate * 1.25);
      // Standard moist adiabatic lapse rate ~6.5 C / km from surface temperature
      synFreezingMeters = Math.max(0.0, (sampled.temperatureC / 6.5) * 1000.0);
    }
  }

  let regWeight = 0.0;
  let regCoverage = 0.0;
  let regPrecipMmHr = 0.0;
  let regWindU = 0.0;
  let regWindV = 0.0;
  let regFreezing = 2800.0;
  let regCloudBase = defaultCloudBase;

  const bracket = params.bracket ?? null;
  if (bracket) {
    const alpha = clamp01(bracket.temporalAlpha);
    const r0 = readRegionalCoverageSlice(
      bracket.epoch0.coverage,
      lonRad,
      latRad,
    );
    const r1 = readRegionalCoverageSlice(
      bracket.epoch1.coverage,
      lonRad,
      latRad,
    );
    if (r0 && r1) {
      regWeight = mix(r0.validWeight, r1.validWeight, alpha);
      regCoverage = mix(r0.coverage, r1.coverage, alpha);
      regPrecipMmHr = mix(r0.precipMmHr, r1.precipMmHr, alpha);
      regWindU = mix(r0.windU10, r1.windU10, alpha);
      regWindV = mix(r0.windV10, r1.windV10, alpha);
      regFreezing = mix(r0.freezingMeters, r1.freezingMeters, alpha);
      regCloudBase = mix(r0.cloudBaseMeters, r1.cloudBaseMeters, alpha);
    } else if (r0) {
      regWeight = r0.validWeight * (1.0 - alpha);
      regCoverage = r0.coverage;
      regPrecipMmHr = r0.precipMmHr;
      regWindU = r0.windU10;
      regWindV = r0.windV10;
      regFreezing = r0.freezingMeters;
      regCloudBase = r0.cloudBaseMeters;
    } else if (r1) {
      regWeight = r1.validWeight * alpha;
      regCoverage = r1.coverage;
      regPrecipMmHr = r1.precipMmHr;
      regWindU = r1.windU10;
      regWindV = r1.windV10;
      regFreezing = r1.freezingMeters;
      regCloudBase = r1.cloudBaseMeters;
    }
  }

  if (!hasSynoptic && regWeight <= 1.0e-5) {
    return {
      active: false,
      longitudeRad: lonRad,
      latitudeRad: latRad,
      altitudeMeters,
      coverage: 0.0,
      precipitationRateMmHr: 0.0,
      precipitationIntensity: 0.0,
      precipitationKind: "none",
      weatherTypeIndex: 0,
      freezingLevelMeters: 2800.0,
      cloudBaseMeters: defaultCloudBase,
      spawnCeilingClearanceMeters: Math.max(
        0.0,
        defaultCloudBase - altitudeMeters,
      ),
      windU10: 0.0,
      windV10: 0.0,
      windSpeed10: 0.0,
      windHeadingRad: 0.0,
      surfaceWetness: 0.0,
      snowCover: 0.0,
      regionalBlendWeight: 0.0,
    };
  }

  const coverage = hasSynoptic
    ? mix(synCoverage, regCoverage, regWeight)
    : regCoverage * regWeight;
  const rawPrecipMmHr = hasSynoptic
    ? mix(synPrecipMmHr, regPrecipMmHr, regWeight)
    : regPrecipMmHr * regWeight;
  const windU10 = hasSynoptic
    ? mix(synWindU, regWindU, regWeight)
    : regWindU * regWeight;
  const windV10 = hasSynoptic
    ? mix(synWindV, regWindV, regWeight)
    : regWindV * regWeight;
  const windSpeed10 = Math.hypot(windU10, windV10);
  const windHeadingRad =
    windSpeed10 > 1.0e-5 ? Math.atan2(windV10, windU10) : 0.0;
  const freezingLevelMeters = hasSynoptic
    ? mix(synFreezingMeters, regFreezing, regWeight)
    : regFreezing;
  const cloudBaseMeters = regWeight > 1.0e-5 ? regCloudBase : defaultCloudBase;

  // Gate precipitation under clear regional skies (`coverage < 0.08`) and fade
  // smoothly to zero when the camera climbs above the cloud base so particles
  // never spawn above cloud decks while keeping `spawnVolume.y > 0` intact.
  const clearSkyGate = clamp01((coverage - 0.05) / 0.15);
  const spawnCeilingClearanceMeters = Math.max(
    0.0,
    cloudBaseMeters - altitudeMeters,
  );
  const belowCloudGate =
    altitudeMeters <= cloudBaseMeters
      ? clamp01((cloudBaseMeters - altitudeMeters) / 120.0 + 0.15)
      : 0.0;
  const effectivePrecipMmHr = rawPrecipMmHr * clearSkyGate;
  const baseIntensity = clamp01(Math.sqrt(effectivePrecipMmHr / 25.0));
  const precipitationIntensity = baseIntensity * belowCloudGate;

  let precipitationKind: CoupledPrecipitationKind = "none";
  let weatherTypeIndex = 0;
  if (precipitationIntensity > 0.01) {
    if (effectivePrecipMmHr >= 38.0 && windSpeed10 >= 18.0) {
      precipitationKind = "hail";
      weatherTypeIndex = 3;
    } else if (
      altitudeMeters >= freezingLevelMeters ||
      freezingLevelMeters <= terrainMeters + 50.0
    ) {
      precipitationKind = "snow";
      weatherTypeIndex = 1;
    } else {
      precipitationKind = "rain";
      weatherTypeIndex = 0;
    }
  }

  const surfaceIsFrozen = terrainMeters >= freezingLevelMeters;
  const surfaceWetness = surfaceIsFrozen
    ? 0.0
    : clamp01(effectivePrecipMmHr / 12.0) * clearSkyGate;
  const snowCover = surfaceIsFrozen
    ? clamp01(0.25 + 0.75 * clamp01(effectivePrecipMmHr / 8.0)) * clearSkyGate
    : 0.0;

  return {
    active: true,
    longitudeRad: lonRad,
    latitudeRad: latRad,
    altitudeMeters,
    coverage,
    precipitationRateMmHr: effectivePrecipMmHr,
    precipitationIntensity,
    precipitationKind,
    weatherTypeIndex,
    freezingLevelMeters,
    cloudBaseMeters,
    spawnCeilingClearanceMeters,
    windU10,
    windV10,
    windSpeed10,
    windHeadingRad,
    surfaceWetness,
    snowCover,
    regionalBlendWeight: regWeight,
  };
}
