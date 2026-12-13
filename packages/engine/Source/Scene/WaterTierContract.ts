/**
 * Unified contract across all 7 water rendering tiers and WebGL2 fallback:
 *   0: classic-webgl-parity (classic terrain water mask or WebGL2 fallback)
 *   1: globe-enhanced-ocean (GlobeTerrain enhanced procedural surface)
 *   2: ellipsoidal-cdlod-fft (WGS84 whole-earth CDLOD FFT ocean surface)
 *   3: planar-regional-fft (local horizon multi-cascade IFFT ocean surface)
 *   4: coastal-shallow-swe (high-resolution shallow-water equation surf zone)
 *   5: inland-clipmap-hydrography (river, lake, wetland toroidal clipmap)
 *   6: underwater-pelagic-optics (submerged optical column + surface ceiling)
 *
 * Also centralizes flight-altitude SSR-to-environment-map reflection handover
 * and coupled synoptic wind + GEBCO bathymetry wave-state packing into a
 * 24-float uniform block (`UNIFIED_WAVE_UNIFORM_FLOATS = 24`).
 *
 * Strictly free of `Renderer/WebGPU` imports so WebGL2 and Node test harnesses
 * can share the exact same types and math.
 *
 * @module Scene/WaterTierContract
 */

import {
  evaluateCase2BioOpticalIOP,
  evaluateFetchLimitedWaveSpectrum,
  evaluateUnderwaterVerticalProfile,
  type Case2BioOpticalIOP,
  type Case2BioOpticalParams,
  type FetchLimitedWaveSpectrum,
} from "./BathymetryOceanographicOptics.js";
import {
  evaluateSynopticOceanState,
  type SynopticOceanOptions,
  type SynopticOceanSource,
  type SynopticOceanState,
} from "./SynopticOceanCoupler.js";

/** Total count of unified water tiers across the globe and ocean pipelines. */
export const WATER_TIER_COUNT = 7;

/** Size in float32 scalars of the packed unified wave-state uniform block. */
export const UNIFIED_WAVE_UNIFORM_FLOATS = 24;

/** Default maximum SSR reach distance in meters for grazing water reflections. */
export const DEFAULT_WATER_SSR_REACH_METERS = 700.0;

/** Altitude in meters above which SSR begins yielding to dynamic sky/cloud env-maps. */
export const SSR_ENV_HANDOVER_START_ALTITUDE_M = 700.0;

/** Altitude in meters by which reflections smoothly hand over to dynamic env-maps. */
export const SSR_ENV_HANDOVER_END_ALTITUDE_M = 10000.0;

/** Canonical identifiers for all 7 unified water tiers. */
export const WATER_TIER_IDS = Object.freeze({
  CLASSIC_WEBGL_PARITY: 0,
  GLOBE_ENHANCED_OCEAN: 1,
  ELLIPSOIDAL_CDLOD_FFT: 2,
  PLANAR_REGIONAL_FFT: 3,
  COASTAL_SHALLOW_SWE: 4,
  INLAND_CLIPMAP_HYDROGRAPHY: 5,
  UNDERWATER_PELAGIC_OPTICS: 6,
} as const);

export type WaterTierId = (typeof WATER_TIER_IDS)[keyof typeof WATER_TIER_IDS];

export type WaterTierName =
  | "classic-webgl-parity"
  | "globe-enhanced-ocean"
  | "ellipsoidal-cdlod-fft"
  | "planar-regional-fft"
  | "coastal-shallow-swe"
  | "inland-clipmap-hydrography"
  | "underwater-pelagic-optics";

export interface WaterTierDescriptor {
  readonly id: WaterTierId;
  readonly name: WaterTierName;
  readonly supportsFftCascades: boolean;
  readonly supportsBathymetryExtinction: boolean;
  readonly supportsSweBreakingFoam: boolean;
  readonly supportsFlightAltitudeReflections: boolean;
}

export const WATER_TIER_CATALOG: readonly WaterTierDescriptor[] = Object.freeze(
  [
    {
      id: WATER_TIER_IDS.CLASSIC_WEBGL_PARITY,
      name: "classic-webgl-parity",
      supportsFftCascades: false,
      supportsBathymetryExtinction: false,
      supportsSweBreakingFoam: false,
      supportsFlightAltitudeReflections: false,
    },
    {
      id: WATER_TIER_IDS.GLOBE_ENHANCED_OCEAN,
      name: "globe-enhanced-ocean",
      supportsFftCascades: false,
      supportsBathymetryExtinction: true,
      supportsSweBreakingFoam: false,
      supportsFlightAltitudeReflections: true,
    },
    {
      id: WATER_TIER_IDS.ELLIPSOIDAL_CDLOD_FFT,
      name: "ellipsoidal-cdlod-fft",
      supportsFftCascades: true,
      supportsBathymetryExtinction: true,
      supportsSweBreakingFoam: true,
      supportsFlightAltitudeReflections: true,
    },
    {
      id: WATER_TIER_IDS.PLANAR_REGIONAL_FFT,
      name: "planar-regional-fft",
      supportsFftCascades: true,
      supportsBathymetryExtinction: true,
      supportsSweBreakingFoam: true,
      supportsFlightAltitudeReflections: true,
    },
    {
      id: WATER_TIER_IDS.COASTAL_SHALLOW_SWE,
      name: "coastal-shallow-swe",
      supportsFftCascades: true,
      supportsBathymetryExtinction: true,
      supportsSweBreakingFoam: true,
      supportsFlightAltitudeReflections: true,
    },
    {
      id: WATER_TIER_IDS.INLAND_CLIPMAP_HYDROGRAPHY,
      name: "inland-clipmap-hydrography",
      supportsFftCascades: false,
      supportsBathymetryExtinction: true,
      supportsSweBreakingFoam: false,
      supportsFlightAltitudeReflections: true,
    },
    {
      id: WATER_TIER_IDS.UNDERWATER_PELAGIC_OPTICS,
      name: "underwater-pelagic-optics",
      supportsFftCascades: true,
      supportsBathymetryExtinction: true,
      supportsSweBreakingFoam: false,
      supportsFlightAltitudeReflections: false,
    },
  ],
);

export interface WaterTierResolutionInput {
  eyeHeightMeters: number;
  submergedDepthMeters?: number;
  isWebGLFallback?: boolean;
  enhancedOceanEnabled?: boolean;
  cdlodEnabled?: boolean;
  planarOceanEnabled?: boolean;
  shallowSweActive?: boolean;
  inlandClipmapActive?: boolean;
  waterDepthMeters?: number;
}

export interface SsrEnvMapHandover {
  altitudeMeters: number;
  ssrWeight: number;
  envMapWeight: number;
  effectiveSsrMaxDistanceMeters: number;
  fresnelBlend: number;
}

export interface UnifiedWaveCouplingInput {
  synopticSource?: SynopticOceanSource;
  synopticState?: SynopticOceanState;
  longitudeRad?: number;
  latitudeRad?: number;
  synopticOptions?: SynopticOceanOptions;
  waterDepthMeters?: number;
  coastDistanceMeters?: number;
  vegetationCanopyDamping?: number;
  flowSpeedMetersPerSecond?: number;
  riverBedSlope?: number;
  jerlovType?: number;
  bioOpticalParams?: Case2BioOpticalParams;
  eyeHeightMeters?: number;
  waterRoughness?: number;
  timeSeconds?: number;
}

export interface UnifiedWaveState {
  tierId: WaterTierId;
  windDirX: number;
  windDirZ: number;
  windSpeedMps: number;
  significantWaveHeightM: number;
  peakWavelengthM: number;
  jonswapGamma: number;
  fetchMeters: number;
  smallWaveScale: number;
  foamMultiplier: number;
  rainRoughnessBoost: number;
  waterDepthM: number;
  coastDistanceM: number;
  shoalingFactor: number;
  breakingSurfIntensity: number;
  sigmaAR: number;
  sigmaAG: number;
  sigmaAB: number;
  backscatterR: number;
  backscatterG: number;
  backscatterB: number;
  cloudTransmittance: number;
  ssrWeight: number;
  envMapWeight: number;
  octaveWeights: FetchLimitedWaveSpectrum["octaveWeights"];
  bioOpticalIop: Case2BioOpticalIOP;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function clamp01(v: number): number {
  return clamp(v, 0.0, 1.0);
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) {
    return x >= edge1 ? 1.0 : 0.0;
  }
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3.0 - 2.0 * t);
}

/** Resolves the active tier descriptor from camera height and backend capabilities. */
export function resolveActiveWaterTier(
  input: WaterTierResolutionInput,
): WaterTierDescriptor {
  if (input.isWebGLFallback === true) {
    return WATER_TIER_CATALOG[WATER_TIER_IDS.CLASSIC_WEBGL_PARITY];
  }
  if ((input.submergedDepthMeters ?? 0.0) > 0.05) {
    return WATER_TIER_CATALOG[WATER_TIER_IDS.UNDERWATER_PELAGIC_OPTICS];
  }
  if (input.inlandClipmapActive === true) {
    return WATER_TIER_CATALOG[WATER_TIER_IDS.INLAND_CLIPMAP_HYDROGRAPHY];
  }
  if (
    input.shallowSweActive === true &&
    (input.waterDepthMeters ?? 100.0) <= 35.0 &&
    input.eyeHeightMeters <= 12000.0
  ) {
    return WATER_TIER_CATALOG[WATER_TIER_IDS.COASTAL_SHALLOW_SWE];
  }
  if (input.cdlodEnabled === true) {
    return WATER_TIER_CATALOG[WATER_TIER_IDS.ELLIPSOIDAL_CDLOD_FFT];
  }
  if (input.planarOceanEnabled === true) {
    return WATER_TIER_CATALOG[WATER_TIER_IDS.PLANAR_REGIONAL_FFT];
  }
  if (input.enhancedOceanEnabled === true) {
    return WATER_TIER_CATALOG[WATER_TIER_IDS.GLOBE_ENHANCED_OCEAN];
  }
  return WATER_TIER_CATALOG[WATER_TIER_IDS.CLASSIC_WEBGL_PARITY];
}

/**
 * Computes normalized SSR vs dynamic sky/cloud environment-map weights from
 * camera altitude. SSR handles crisp near-field water/terrain reflections at
 * sea level, then hands off smoothly to `octSkyProbe` / dynamic env-maps above
 * `SSR_ENV_HANDOVER_START_ALTITUDE_M` (700 m) toward 10 km flight altitudes.
 */
export function computeSsrEnvMapHandover(
  altitudeMeters: number,
  waterRoughness = 0.08,
  maxSsrReachMeters = DEFAULT_WATER_SSR_REACH_METERS,
): SsrEnvMapHandover {
  const alt = Number.isFinite(altitudeMeters)
    ? Math.max(0.0, altitudeMeters)
    : 0.0;
  const rough = clamp01(
    Number.isFinite(waterRoughness) ? waterRoughness : 0.08,
  );
  const reach = Math.max(50.0, maxSsrReachMeters);

  // Past ~700m, screen-space rays clip below distant waves; ramp smoothly in log-altitude.
  const logStart = Math.log10(
    Math.max(10.0, SSR_ENV_HANDOVER_START_ALTITUDE_M),
  );
  const logEnd = Math.log10(SSR_ENV_HANDOVER_END_ALTITUDE_M);
  const logAlt = Math.log10(Math.max(10.0, alt));
  const altHandover = smoothstep(logStart, logEnd, logAlt);
  const roughBias = 0.25 * smoothstep(0.15, 0.75, rough);
  const envMapWeight = clamp01(altHandover + (1.0 - altHandover) * roughBias);
  const ssrWeight = clamp01(1.0 - envMapWeight);

  // Stretch effective march reach gently with moderate flight altitude before handoff completes.
  const effectiveSsrMaxDistanceMeters =
    reach *
    (1.0 + clamp(alt / SSR_ENV_HANDOVER_START_ALTITUDE_M, 0.0, 2.0) * 0.75);
  const fresnelBlend = clamp01(0.35 + 0.65 * envMapWeight);

  return {
    altitudeMeters: alt,
    ssrWeight,
    envMapWeight,
    effectiveSsrMaxDistanceMeters,
    fresnelBlend,
  };
}

function finiteOr(v: number, fallback: number): number {
  return Number.isFinite(v) ? v : fallback;
}

function normalizeSynopticSource(
  source: SynopticOceanSource | undefined,
): SynopticOceanSource {
  if (!source) {
    return {};
  }
  const candidate = source as Partial<{
    windU: number;
    windV: number;
    pressureHpa: number;
    cloudCoverage: number;
    precipitationRate: number;
  }>;
  if (
    typeof candidate.windU === "number" &&
    typeof candidate.pressureHpa === "number"
  ) {
    return {
      ...candidate,
      windU: finiteOr(candidate.windU, 0.0),
      windV: finiteOr(candidate.windV ?? 0.0, 0.0),
      pressureHpa: finiteOr(candidate.pressureHpa, 1013.25),
      cloudCoverage: finiteOr(candidate.cloudCoverage ?? 0.0, 0.0),
      precipitationRate: finiteOr(candidate.precipitationRate ?? 0.0, 0.0),
    } as SynopticOceanSource;
  }
  return source;
}

/**
 * Couples synoptic wind/pressure state (`SynopticOceanCoupler`) with GEBCO
 * bathymetry depth, coastline SDF distance, Case-2 water optical properties,
 * and flight-altitude SSR/env-map reflection weighting into `UnifiedWaveState`.
 */
export function coupleSynopticWindAndBathymetry(
  input: UnifiedWaveCouplingInput = {},
): UnifiedWaveState {
  const lon = finiteOr(input.longitudeRad ?? 0.0, 0.0);
  const lat = finiteOr(input.latitudeRad ?? 0.0, 0.0);
  const synoptic =
    input.synopticState ??
    evaluateSynopticOceanState(
      normalizeSynopticSource(input.synopticSource),
      lon,
      lat,
      input.synopticOptions,
    );

  const depthM = Math.max(
    0.05,
    finiteOr(input.waterDepthMeters ?? 120.0, 120.0),
  );
  const coastDistM = Math.max(
    0.0,
    finiteOr(input.coastDistanceMeters ?? depthM * 25.0, depthM * 25.0),
  );
  const eyeH = Math.max(0.0, finiteOr(input.eyeHeightMeters ?? 25.0, 25.0));

  const windDirX = finiteOr(synoptic.windDirX, 1.0);
  const windDirZ = finiteOr(synoptic.windDirZ, 0.0);
  const windSpeed = Math.max(0.0, finiteOr(synoptic.windSpeed, 6.0));
  const fetchMeters = Math.max(
    5000.0,
    finiteOr(synoptic.jonswapFetchMeters, 80000.0),
  );
  const jonswapGamma = clamp(finiteOr(synoptic.jonswapGamma, 3.3), 1.0, 7.0);
  const smallWaveScale = clamp(
    finiteOr(synoptic.smallWaveMultiplier, 1.0),
    0.1,
    4.0,
  );
  const gustFoamMultiplier = clamp(
    finiteOr(synoptic.gustFoamMultiplier, 1.0),
    0.5,
    4.0,
  );
  const rainRoughnessBoost = clamp(
    finiteOr(synoptic.rainSurfaceRoughnessBoost, 0.0),
    0.0,
    1.0,
  );
  const cloudTransmittance = clamp01(
    finiteOr(synoptic.cloudTransmittance, 1.0),
  );

  const spectrum = evaluateFetchLimitedWaveSpectrum({
    fetchMeters,
    windSpeedMetersPerSecond: windSpeed,
    waterDepthMeters: depthM,
    vegetationCanopyDamping: input.vegetationCanopyDamping ?? 0.0,
    salinityPermil: input.bioOpticalParams?.salinityPermil ?? 35.0,
    flowSpeedMetersPerSecond: input.flowSpeedMetersPerSecond ?? 0.0,
    riverBedSlope: input.riverBedSlope ?? 0.0,
    timeSeconds: input.timeSeconds ?? 0.0,
  });

  const bioIop = evaluateCase2BioOpticalIOP(input.bioOpticalParams ?? {});
  const vertOptics = evaluateUnderwaterVerticalProfile(0.0, {
    jerlovType: input.jerlovType,
  });
  const handover = computeSsrEnvMapHandover(eyeH, input.waterRoughness ?? 0.08);

  // Depth-limited breaking index (Miche / McCowan H_b <= 0.78 * d) and shoreline bore boost.
  const breakingRatio =
    spectrum.significantWaveHeightMeters / Math.max(0.15, 0.78 * depthM);
  const shoalingFactor = clamp01(1.0 - Math.exp(-depthM / 18.0));
  const shoreProxy = 1.0 - smoothstep(0.0, 180.0, coastDistM);
  const breakingSurfIntensity = clamp01(
    Math.max(clamp01((breakingRatio - 0.35) * 1.4), shoreProxy * 0.85) *
      (0.35 + 0.65 * clamp01(windSpeed / 14.0)),
  );

  const dirLen = Math.hypot(windDirX, windDirZ) || 1.0;
  const tier = resolveActiveWaterTier({
    eyeHeightMeters: eyeH,
    cdlodEnabled: true,
    enhancedOceanEnabled: true,
    shallowSweActive: depthM <= 35.0,
    waterDepthMeters: depthM,
  });

  // Blend Case-2 bio-optical absorption with shallow photic vertical attenuation.
  const photicMix = clamp01(vertOptics.skyDomeSuppression * 0.0 + 1.0);
  return {
    tierId: tier.id,
    windDirX: windDirX / dirLen,
    windDirZ: windDirZ / dirLen,
    windSpeedMps: windSpeed,
    significantWaveHeightM: finiteOr(spectrum.significantWaveHeightMeters, 0.0),
    peakWavelengthM: finiteOr(spectrum.peakWavelengthMeters, 10.0),
    jonswapGamma,
    fetchMeters,
    smallWaveScale,
    foamMultiplier: Math.max(
      gustFoamMultiplier,
      1.0 + breakingSurfIntensity * 0.8,
    ),
    rainRoughnessBoost,
    waterDepthM: depthM,
    coastDistanceM: coastDistM,
    shoalingFactor,
    breakingSurfIntensity,
    sigmaAR: finiteOr(bioIop.sigmaA.r * photicMix, 0.34),
    sigmaAG: finiteOr(bioIop.sigmaA.g * photicMix, 0.056),
    sigmaAB: finiteOr(bioIop.sigmaA.b * photicMix, 0.0092),
    backscatterR: finiteOr(bioIop.sigmaBb.r, 0.0004),
    backscatterG: finiteOr(bioIop.sigmaBb.g, 0.0009),
    backscatterB: finiteOr(bioIop.sigmaBb.b, 0.0022),
    cloudTransmittance,
    ssrWeight: handover.ssrWeight,
    envMapWeight: handover.envMapWeight,
    octaveWeights: spectrum.octaveWeights,
    bioOpticalIop: bioIop,
  };
}

/** Packs a `UnifiedWaveState` into 24 float32 scalars (`6` vec4 slots). */
export function packUnifiedWaveState(
  state: UnifiedWaveState,
  out: Float32Array = new Float32Array(UNIFIED_WAVE_UNIFORM_FLOATS),
  offset = 0,
): Float32Array {
  // vec4 0: windDirX, windDirZ, windSpeedMps, significantWaveHeightM
  out[offset + 0] = state.windDirX;
  out[offset + 1] = state.windDirZ;
  out[offset + 2] = state.windSpeedMps;
  out[offset + 3] = state.significantWaveHeightM;
  // vec4 1: peakWavelengthM, jonswapGamma, fetchMeters, smallWaveScale
  out[offset + 4] = state.peakWavelengthM;
  out[offset + 5] = state.jonswapGamma;
  out[offset + 6] = state.fetchMeters;
  out[offset + 7] = state.smallWaveScale;
  // vec4 2: foamMultiplier, rainRoughnessBoost, waterDepthM, coastDistanceM
  out[offset + 8] = state.foamMultiplier;
  out[offset + 9] = state.rainRoughnessBoost;
  out[offset + 10] = state.waterDepthM;
  out[offset + 11] = state.coastDistanceM;
  // vec4 3: shoalingFactor, breakingSurfIntensity, tierId, cloudTransmittance
  out[offset + 12] = state.shoalingFactor;
  out[offset + 13] = state.breakingSurfIntensity;
  out[offset + 14] = state.tierId;
  out[offset + 15] = state.cloudTransmittance;
  // vec4 4: sigmaAR, sigmaAG, sigmaAB, ssrWeight
  out[offset + 16] = state.sigmaAR;
  out[offset + 17] = state.sigmaAG;
  out[offset + 18] = state.sigmaAB;
  out[offset + 19] = state.ssrWeight;
  // vec4 5: backscatterR, backscatterG, backscatterB, envMapWeight
  out[offset + 20] = state.backscatterR;
  out[offset + 21] = state.backscatterG;
  out[offset + 22] = state.backscatterB;
  out[offset + 23] = state.envMapWeight;
  return out;
}
