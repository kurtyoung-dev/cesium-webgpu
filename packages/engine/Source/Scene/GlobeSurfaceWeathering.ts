/**
 * Backend-agnostic globe surface weathering resolver and CPU reference math for
 * snow-cover accumulation, Lekner & Dorf (1988) porous rain wetness + puddles +
 * cliff runnels, Mikkelsen (2022) `weight^7` hex-tiling, and cosine-space Airy
 * primary (`42 deg`) + secondary (`51 deg`) rainbow dispersion.
 *
 * Bridges the weather particle snow accumulator (`context._weatherCache.snowCover`
 * and `AtmosphericConditions.effects.precipitation.snowCover`) plus explicit
 * `Globe` dials (`snowCover`, `surfaceWetness`, `rainbowStrength`) into both
 * `GlobeTerrain.wgsl` (`GLOBE_SURFACE_WEATHERING`) and `GlobeFS.glsl`
 * (`APPLY_SURFACE_WEATHERING`). All dials default to `0.0`, keeping the default
 * render byte-identical.
 *
 * References:
 *   - Lekner & Dorf, "Why some things are darker when wet", Applied Optics 27(7), 1988.
 *   - Mikkelsen, "Practical Real-Time Hex-Tiling", JCGT 11(3), 2022; HuberyLL/ponlai (MIT).
 *   - Sadeghi et al., "Physically-Based Simulation of Rainbows", ACM TOG 2012; Rolandjg/fableflight (MIT).
 */

import { type NoaaImsSnowProvider } from "./NoaaImsSnowProvider.js";

export interface GlobeSurfaceWeatheringState {
  readonly active: boolean;
  readonly snowCover: number;
  readonly wetness: number;
  readonly rainbowStrength: number;
}

const INACTIVE_SURFACE_WEATHERING: GlobeSurfaceWeatheringState = Object.freeze({
  active: false,
  snowCover: 0.0,
  wetness: 0.0,
  rainbowStrength: 0.0,
});

function clampUnit(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0.0) {
    return 0.0;
  }
  return value >= 1.0 ? 1.0 : value;
}

/**
 * Resolves live `[0, 1]` `(snowCover, wetness, rainbowStrength)` scalars for
 * the current frame. Returns `INACTIVE_SURFACE_WEATHERING` (`active === false`,
 * all zeros) whenever no weathering dial or snow accumulation is active.
 */
export function resolveGlobeSurfaceWeathering(
  tileProvider:
    | {
        snowCover?: unknown;
        surfaceWetness?: unknown;
        rainbowStrength?: unknown;
        imsSnowProvider?: NoaaImsSnowProvider;
      }
    | null
    | undefined,
  frameState:
    | {
        camera?: {
          positionCartographic?: {
            longitude?: number;
            latitude?: number;
          };
        };
        atmosphericConditions?: {
          weather?: {
            snowCover?: unknown;
            surfaceWetness?: unknown;
            rainbowStrength?: unknown;
          };
          effects?: {
            precipitation?: { snowCover?: unknown };
            optics?: { rainbow?: unknown };
          };
        };
        context?: {
          _weatherCache?: { snowCover?: unknown };
        };
        coupledWeatherState?: {
          readonly active?: unknown;
          readonly snowCover?: unknown;
          readonly surfaceWetness?: unknown;
          readonly imsSnowCover?: unknown;
        } | null;
      }
    | null
    | undefined,
): GlobeSurfaceWeatheringState {
  const atm = frameState?.atmosphericConditions;
  const coupled =
    frameState?.coupledWeatherState?.active === true
      ? frameState.coupledWeatherState
      : null;
  let imsSnow = 0.0;
  const imsProv = tileProvider?.imsSnowProvider;
  const camCarto = frameState?.camera?.positionCartographic;
  if (
    imsProv &&
    imsProv.enabled &&
    imsProv.ready &&
    typeof camCarto?.longitude === "number" &&
    typeof camCarto?.latitude === "number"
  ) {
    imsSnow = clampUnit(
      imsProv.sampleSnowAndIceAtLonLat(camCarto.longitude, camCarto.latitude)
        .snowCover,
    );
  }
  const snowCover = Math.max(
    clampUnit(tileProvider?.snowCover),
    clampUnit(atm?.weather?.snowCover),
    clampUnit(atm?.effects?.precipitation?.snowCover),
    clampUnit(frameState?.context?._weatherCache?.snowCover),
    clampUnit(coupled?.snowCover),
    clampUnit(coupled?.imsSnowCover),
    imsSnow,
  );
  const wetness = Math.max(
    clampUnit(tileProvider?.surfaceWetness),
    clampUnit(atm?.weather?.surfaceWetness),
    clampUnit(coupled?.surfaceWetness),
  );
  const rainbowStrength = Math.max(
    clampUnit(tileProvider?.rainbowStrength),
    clampUnit(atm?.weather?.rainbowStrength),
    clampUnit(atm?.effects?.optics?.rainbow),
  );
  if (snowCover <= 1.0e-5 && wetness <= 1.0e-5 && rainbowStrength <= 1.0e-5) {
    return INACTIVE_SURFACE_WEATHERING;
  }
  return {
    active: true,
    snowCover,
    wetness,
    rainbowStrength,
  };
}

/**
 * CPU reference for Mikkelsen `weight^7` hex-tiling barycentric weights.
 * Returns normalized `[w0, w1, w2]` and the number of active taps above `threshold`.
 */
export function evaluateMikkelsenHexWeights(
  u: number,
  v: number,
  threshold: number = 0.002,
): { weights: [number, number, number]; activeTaps: number } {
  const skewX = u + v * 0.57735027;
  const skewY = v * 1.15470054;
  const fx = skewX - Math.floor(skewX);
  const fy = skewY - Math.floor(skewY);
  let b0: number;
  let b1: number;
  let b2: number;
  if (fx + fy > 1.0) {
    // Upper triangle vertices: (1,0), (0,1), (1,1) -> barycentrics (1-fy, 1-fx, fx+fy-1)
    b0 = Math.max(0.0, 1.0 - fy);
    b1 = Math.max(0.0, 1.0 - fx);
    b2 = Math.max(0.0, fx + fy - 1.0);
  } else {
    b0 = Math.max(0.0, 1.0 - fx - fy);
    b1 = Math.max(0.0, fx);
    b2 = Math.max(0.0, fy);
  }
  const p7 = (x: number): number => {
    const x2 = x * x;
    const x4 = x2 * x2;
    return x4 * x2 * x;
  };
  const r0 = p7(b0);
  const r1 = p7(b1);
  const r2 = p7(b2);
  const invSum = 1.0 / Math.max(r0 + r1 + r2, 1.0e-8);
  const w0 = r0 * invSum;
  const w1 = r1 * invSum;
  const w2 = r2 * invSum;
  const activeTaps =
    (w0 > threshold ? 1 : 0) +
    (w1 > threshold ? 1 : 0) +
    (w2 > threshold ? 1 : 0);
  return { weights: [w0, w1, w2], activeTaps };
}

/**
 * CPU reference for Lekner & Dorf (1988) porous diffuse darkening + puddle
 * Fresnel blend.
 */
export function evaluateLeknerDorfWetAlbedo(
  albedo: readonly [number, number, number],
  wetness: number,
  upDotNormal: number,
): [number, number, number] {
  const w = clampUnit(wetness);
  if (w <= 0.0) {
    return [albedo[0], albedo[1], albedo[2]];
  }
  const luma = 0.2126 * albedo[0] + 0.7152 * albedo[1] + 0.0722 * albedo[2];
  const porousFactor = 1.0 + (0.44 + 0.36 * Math.min(luma, 1.0) - 1.0) * w;
  const puddleMask =
    w * Math.max(0.0, Math.min(1.0, (upDotNormal - 0.86) / 0.12));
  const darken = porousFactor * (1.0 - 0.18 * puddleMask);
  return [albedo[0] * darken, albedo[1] * darken, albedo[2] * darken];
}

/**
 * CPU reference for cosine-space Airy primary (`42 deg`) + secondary (`51 deg`)
 * rainbow spectral dispersion (`antiSolarCos = dot(rayDirFromEye, -sunDir)`).
 */
export function evaluateAiryRainbowCosineLobe(
  antiSolarCos: number,
  rainbowStrength: number,
): [number, number, number] {
  const s = clampUnit(rainbowStrength);
  if (s <= 0.0) {
    return [0.0, 0.0, 0.0];
  }
  const padeGauss = (mu: number, center: number, invWidth: number): number => {
    const d = (mu - center) * invWidth;
    const d2 = d * d;
    return 1.0 / (1.0 + d2 + 0.5 * d2 * d2);
  };
  const pR = padeGauss(antiSolarCos, 0.73963, 72.0);
  const pG = padeGauss(antiSolarCos, 0.75011, 76.0);
  const pB = padeGauss(antiSolarCos, 0.75927, 78.0);
  const sR = padeGauss(antiSolarCos, 0.63742, 46.0) * 0.36;
  const sG = padeGauss(antiSolarCos, 0.61841, 46.0) * 0.36;
  const sB = padeGauss(antiSolarCos, 0.59902, 46.0) * 0.36;
  return [(pR + sR) * s, (pG + sG) * s, (pB + sB) * s];
}

export const TERRAIN_ENU_LON_CYCLES = 200000.0;
export const TERRAIN_ENU_LAT_CYCLES = 100000.0;

export interface GlobeTerrainPbrSynthesisState {
  readonly active: boolean;
  readonly cliffStrength: number;
  readonly snowlineMeters: number;
  readonly wetShoreWidth: number;
}

export interface WorldCoverBiomeParams {
  readonly roughness: number;
  readonly rockiness: number;
  readonly snowHold: number;
  readonly albedoTint: readonly [number, number, number];
}

export const WORLDCOVER_BIOME_TABLE: Readonly<
  Record<number, WorldCoverBiomeParams>
> = Object.freeze<Record<number, WorldCoverBiomeParams>>({
  10: Object.freeze<WorldCoverBiomeParams>({
    roughness: 0.78,
    rockiness: 0.1,
    snowHold: 0.45,
    albedoTint: [0.88, 0.96, 0.84],
  }),
  20: Object.freeze<WorldCoverBiomeParams>({
    roughness: 0.82,
    rockiness: 0.2,
    snowHold: 0.55,
    albedoTint: [0.95, 0.96, 0.88],
  }),
  30: Object.freeze<WorldCoverBiomeParams>({
    roughness: 0.86,
    rockiness: 0.15,
    snowHold: 0.75,
    albedoTint: [0.94, 0.98, 0.9],
  }),
  40: Object.freeze<WorldCoverBiomeParams>({
    roughness: 0.8,
    rockiness: 0.08,
    snowHold: 0.7,
    albedoTint: [0.98, 0.98, 0.92],
  }),
  50: Object.freeze<WorldCoverBiomeParams>({
    roughness: 0.58,
    rockiness: 0.65,
    snowHold: 0.4,
    albedoTint: [0.95, 0.95, 0.96],
  }),
  60: Object.freeze<WorldCoverBiomeParams>({
    roughness: 0.9,
    rockiness: 0.88,
    snowHold: 0.8,
    albedoTint: [1.0, 0.98, 0.95],
  }),
  70: Object.freeze<WorldCoverBiomeParams>({
    roughness: 0.35,
    rockiness: 0.05,
    snowHold: 1.0,
    albedoTint: [1.0, 1.02, 1.04],
  }),
  80: Object.freeze<WorldCoverBiomeParams>({
    roughness: 0.12,
    rockiness: 0.0,
    snowHold: 0.0,
    albedoTint: [0.92, 0.96, 1.0],
  }),
  90: Object.freeze<WorldCoverBiomeParams>({
    roughness: 0.42,
    rockiness: 0.05,
    snowHold: 0.35,
    albedoTint: [0.9, 0.95, 0.92],
  }),
  95: Object.freeze<WorldCoverBiomeParams>({
    roughness: 0.5,
    rockiness: 0.05,
    snowHold: 0.1,
    albedoTint: [0.88, 0.95, 0.88],
  }),
  100: Object.freeze<WorldCoverBiomeParams>({
    roughness: 0.88,
    rockiness: 0.35,
    snowHold: 0.9,
    albedoTint: [0.92, 0.94, 0.88],
  }),
});

const INACTIVE_TERRAIN_PBR: GlobeTerrainPbrSynthesisState = Object.freeze({
  active: false,
  cliffStrength: 0.0,
  snowlineMeters: 2400.0,
  wetShoreWidth: 0.18,
});

export function resolveGlobeTerrainPbrSynthesis(
  tileProvider:
    | {
        enableTerrainPbrSynthesis?: unknown;
        terrainPbrCliffStrength?: unknown;
        terrainPbrSnowlineMeters?: unknown;
        terrainPbrWetShoreWidth?: unknown;
      }
    | null
    | undefined,
  frameState?:
    | {
        terrainPbrSynthesis?: unknown;
      }
    | null
    | undefined,
): GlobeTerrainPbrSynthesisState {
  const enabled =
    tileProvider?.enableTerrainPbrSynthesis === true ||
    frameState?.terrainPbrSynthesis === true;
  if (!enabled) {
    return INACTIVE_TERRAIN_PBR;
  }
  const cliffRaw = tileProvider?.terrainPbrCliffStrength;
  const cliffStrength =
    typeof cliffRaw === "number" && Number.isFinite(cliffRaw)
      ? Math.max(0.0, Math.min(1.0, cliffRaw))
      : 0.65;
  const snowRaw = tileProvider?.terrainPbrSnowlineMeters;
  const snowlineMeters =
    typeof snowRaw === "number" && Number.isFinite(snowRaw)
      ? Math.max(0.0, snowRaw)
      : 2400.0;
  const shoreRaw = tileProvider?.terrainPbrWetShoreWidth;
  const wetShoreWidth =
    typeof shoreRaw === "number" && Number.isFinite(shoreRaw)
      ? Math.max(0.01, Math.min(0.5, shoreRaw))
      : 0.18;
  return {
    active: true,
    cliffStrength,
    snowlineMeters,
    wetShoreWidth,
  };
}

export interface TerrainPbrEvalInput {
  readonly baseColor: readonly [number, number, number];
  readonly upDotN: number;
  readonly northAspect: number;
  readonly heightM: number;
  readonly waterMask: number;
  readonly cliffStrength: number;
  readonly snowlineMeters?: number;
  readonly wetShoreWidth?: number;
  readonly worldCoverClass?: number;
}

export function evaluateEnuTerrainPbrSynthesis(input: TerrainPbrEvalInput): {
  color: [number, number, number];
  roughness: number;
} {
  const biome =
    WORLDCOVER_BIOME_TABLE[input.worldCoverClass ?? 60] ??
    WORLDCOVER_BIOME_TABLE[60];
  let r = input.baseColor[0] * biome.albedoTint[0];
  let g = input.baseColor[1] * biome.albedoTint[1];
  let b = input.baseColor[2] * biome.albedoTint[2];

  const upDot = Math.max(0.0, Math.min(1.0, input.upDotN));
  const steep = Math.max(0.0, Math.min(1.0, (0.78 - upDot) / 0.36));
  const cliffBlend = steep * clampUnit(input.cliffStrength) * biome.rockiness;
  if (cliffBlend > 1.0e-4) {
    const strata = 0.82 + 0.18 * Math.sin(input.heightM * 0.28);
    const rockR = 0.24 * strata;
    const rockG = 0.22 * strata;
    const rockB = 0.2 * strata;
    r = r * (1.0 - cliffBlend) + rockR * cliffBlend;
    g = g * (1.0 - cliffBlend) + rockG * cliffBlend;
    b = b * (1.0 - cliffBlend) + rockB * cliffBlend;
  }

  const snowline = input.snowlineMeters ?? 2400.0;
  const effectiveHeight = input.heightM + input.northAspect * 280.0;
  const altFactor = Math.max(
    0.0,
    Math.min(1.0, (effectiveHeight - snowline) / 600.0),
  );
  const snowSlopeHold = Math.max(0.0, Math.min(1.0, (upDot - 0.52) / 0.28));
  const snowAmount = altFactor * snowSlopeHold * biome.snowHold;
  if (snowAmount > 1.0e-4) {
    r = r * (1.0 - snowAmount) + 0.9 * snowAmount;
    g = g * (1.0 - snowAmount) + 0.93 * snowAmount;
    b = b * (1.0 - snowAmount) + 0.97 * snowAmount;
  }

  const shoreWidth = input.wetShoreWidth ?? 0.18;
  const wm = Math.max(0.0, Math.min(1.0, input.waterMask));
  const shoreBand =
    wm > 0.0 && wm < 0.55
      ? Math.max(
          0.0,
          Math.min(1.0, (shoreWidth - Math.abs(wm - 0.3)) / shoreWidth),
        )
      : 0.0;
  if (shoreBand > 1.0e-4) {
    const dark = 1.0 - 0.42 * shoreBand;
    r *= dark;
    g *= dark;
    b *= dark;
  }

  const roughness = Math.max(
    0.08,
    Math.min(
      0.98,
      biome.roughness * (1.0 - 0.55 * shoreBand) * (1.0 - 0.3 * snowAmount),
    ),
  );
  return { color: [r, g, b], roughness };
}

export default {
  TERRAIN_ENU_LON_CYCLES,
  TERRAIN_ENU_LAT_CYCLES,
  resolveGlobeSurfaceWeathering,
  resolveGlobeTerrainPbrSynthesis,
  evaluateEnuTerrainPbrSynthesis,
  WORLDCOVER_BIOME_TABLE,
  evaluateMikkelsenHexWeights,
  evaluateLeknerDorfWetAlbedo,
  evaluateAiryRainbowCosineLobe,
};
