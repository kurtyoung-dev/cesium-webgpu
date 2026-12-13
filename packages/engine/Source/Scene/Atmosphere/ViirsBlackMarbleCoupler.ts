/**
 * Pre-tonemap linear-HDR VIIRS Black Marble and permissive Overture Maps
 * urban night illumination coupler.
 *
 * Aggregates NASA VIIRS Black Marble radiance grids (`Public Domain`) and
 * Overture Maps road/building densities (`CDLA-Permissive-2.0`, zero `ODbL`)
 * into camera-relative RTE `SkyGlowContributor` emitters for `BlackMarbleSkyGlow`
 * and linear-HDR pre-tonemap building/street-light bloom radiance.
 *
 * Strictly free of `Renderer/WebGPU` imports.
 *
 * @module Scene/Atmosphere/ViirsBlackMarbleCoupler
 */

import { Cartesian3 } from "@cesium/core";
import {
  MAX_SKYGLOW_CONTRIBUTORS,
  packSkyGlowContributorsRTE,
  type SkyGlowContributor,
} from "./BlackMarbleSkyGlow.js";

export interface ViirsSourceSpec {
  readonly id: string;
  readonly name: string;
  readonly license: "Public-Domain" | "CDLA-Permissive-2.0";
  readonly allowsCommercialStaticEmbed: boolean;
}

/** Permissive-only night-city GIS sources (zero ODbL). */
export const VIIRS_NIGHT_PERMISSIVE_SOURCES: readonly ViirsSourceSpec[] =
  Object.freeze([
    {
      id: "nasa-viirs-black-marble",
      name: "NASA VIIRS Black Marble Nighttime Lights",
      license: "Public-Domain",
      allowsCommercialStaticEmbed: true,
    },
    {
      id: "overture-maps-buildings-roads",
      name: "Overture Maps Buildings and Transportation Vectors",
      license: "CDLA-Permissive-2.0",
      allowsCommercialStaticEmbed: true,
    },
  ]);

export interface ViirsCityCellInput {
  readonly longitudeRad: number;
  readonly latitudeRad: number;
  readonly elevationMeters?: number;
  readonly viirsRadianceNwCm2Sr: number;
  readonly roadDensity?: number;
  readonly ledFraction?: number;
  readonly radiusMeters?: number;
  readonly sourceId?: string;
  readonly license?: string;
}

export interface ViirsSurfaceEmissionInput {
  readonly viirsRadianceNwCm2Sr: number;
  readonly roadDensity?: number;
  readonly buildingFraction?: number;
  readonly cameraDistanceMeters: number;
  readonly sunElevationSin: number;
  readonly ledFraction?: number;
}

export interface ViirsSurfaceEmissionResult {
  readonly stage: "linear-hdr-pre-tonemap";
  readonly nightGate: number;
  readonly emissiveRgb: readonly [number, number, number];
  readonly streetBloomIntensity: number;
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

function assertPermissiveLicense(sourceId: string, license: string): void {
  if (license.toLowerCase().includes("odbl")) {
    throw new Error(
      `VIIRS night source '${sourceId}' uses disallowed ODbL license`,
    );
  }
}

/**
 * Converts permissive VIIRS radiance + Overture urban corridor samples into
 * up to `MAX_SKYGLOW_CONTRIBUTORS` (8) sorted `SkyGlowContributor` entries.
 */
export function extractViirsSkyGlowContributors(
  cells: ReadonlyArray<ViirsCityCellInput>,
  cameraPositionWC?: {
    readonly x: number;
    readonly y: number;
    readonly z: number;
  },
): SkyGlowContributor[] {
  if (!cells || cells.length === 0) {
    return [];
  }
  const contributors: SkyGlowContributor[] = [];
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i];
    assertPermissiveLicense(
      cell.sourceId ?? "nasa-viirs-black-marble",
      cell.license ?? "Public-Domain",
    );
    const rad = Math.max(0.0, cell.viirsRadianceNwCm2Sr);
    if (rad <= 1e-4) {
      continue;
    }
    const pos = Cartesian3.fromRadians(
      cell.longitudeRad,
      cell.latitudeRad,
      cell.elevationMeters ?? 0.0,
    );
    const ledFrac = clamp01(cell.ledFraction ?? 0.35);
    const roadBoost = 1.0 + 0.65 * clamp01(cell.roadDensity ?? 0.4);
    contributors.push({
      positionWC: { x: pos.x, y: pos.y, z: pos.z },
      radiusMeters: Math.max(500.0, cell.radiusMeters ?? 18000.0),
      radiance: clamp((rad / 60.0) * roadBoost, 0.0, 12.0),
      warmFraction: 1.0 - ledFrac,
    });
  }

  if (cameraPositionWC) {
    contributors.sort((a, b) => {
      const da = Math.hypot(
        a.positionWC.x - cameraPositionWC.x,
        a.positionWC.y - cameraPositionWC.y,
        a.positionWC.z - cameraPositionWC.z,
      );
      const db = Math.hypot(
        b.positionWC.x - cameraPositionWC.x,
        b.positionWC.y - cameraPositionWC.y,
        b.positionWC.z - cameraPositionWC.z,
      );
      return b.radiance / (1.0 + db * 1e-4) - a.radiance / (1.0 + da * 1e-4);
    });
  } else {
    contributors.sort((a, b) => b.radiance - a.radiance);
  }

  return contributors.slice(0, MAX_SKYGLOW_CONTRIBUTORS);
}

/**
 * Packs permissive VIIRS + Overture city emitters directly into a camera-relative
 * 32-float RTE uniform tail buffer compatible with `BlackMarbleSkyGlow.wgsl`.
 */
export function packViirsSkyGlowUniformsRTE(
  cells: ReadonlyArray<ViirsCityCellInput>,
  cameraPositionWC: {
    readonly x: number;
    readonly y: number;
    readonly z: number;
  },
  out: Float32Array = new Float32Array(MAX_SKYGLOW_CONTRIBUTORS * 4),
): number {
  const contributors = extractViirsSkyGlowContributors(cells, cameraPositionWC);
  return packSkyGlowContributorsRTE(contributors, cameraPositionWC, out);
}

/**
 * Evaluates linear-HDR pre-tonemap terrain/building emissive radiance and
 * distance-attenuated street-light bloom so auto-exposure and tone-mapping act
 * once over unified city + sky radiance.
 */
export function evaluateViirsSurfaceEmission(
  input: ViirsSurfaceEmissionInput,
): ViirsSurfaceEmissionResult {
  const nightGate = 1.0 - smoothstep(-0.08, 0.12, input.sunElevationSin);
  const rad = Math.max(0.0, input.viirsRadianceNwCm2Sr);
  if (nightGate <= 1e-5 || rad <= 1e-5) {
    return {
      stage: "linear-hdr-pre-tonemap",
      nightGate,
      emissiveRgb: [0.0, 0.0, 0.0],
      streetBloomIntensity: 0.0,
    };
  }

  const roadDensity = clamp01(input.roadDensity ?? 0.5);
  const buildingFrac = clamp01(input.buildingFraction ?? 0.4);
  const ledFrac = clamp01(input.ledFraction ?? 0.35);

  const distM = Math.max(10.0, input.cameraDistanceMeters);
  const nearStreetFade = 1.0 - smoothstep(1200.0, 28000.0, distM);
  const windowGain = 0.55 + 0.85 * buildingFrac;
  const streetGain = 0.45 + 1.15 * roadDensity * nearStreetFade;
  const hdrScale = (rad / 45.0) * nightGate * (windowGain + streetGain);

  // Blend classic sodium amber [1.0, 0.58, 0.18] with modern 4000K LED [0.95, 0.84, 0.66].
  const r = hdrScale * (1.0 * (1.0 - ledFrac) + 0.95 * ledFrac);
  const g = hdrScale * (0.58 * (1.0 - ledFrac) + 0.84 * ledFrac);
  const b = hdrScale * (0.18 * (1.0 - ledFrac) + 0.66 * ledFrac);

  return {
    stage: "linear-hdr-pre-tonemap",
    nightGate,
    emissiveRgb: [r, g, b],
    streetBloomIntensity: hdrScale * roadDensity * nearStreetFade,
  };
}
