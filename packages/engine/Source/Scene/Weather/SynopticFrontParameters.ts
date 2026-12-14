/**
 * Deterministic backend-neutral synoptic frontal system parameter packer for
 * live GPU procedural weather map synthesis (`Compute/ProceduralWeatherMap.wgsl`).
 *
 * Packs 20 baroclinic pressure centers (12 extratropical cyclones with
 * Norwegian-model cold/warm fronts + 8 subtropical/polar anticyclones) onto the
 * 3D unit sphere so the GPU shader evaluates exact great-circle geometry with
 * 0.0 dateline seam, smooth `sin(PI * phase)^0.75` lifecycle envelopes (reseeded
 * strictly at `envelope == 0` for zero pops), `[-72 deg, +72 deg]` latitude
 * bounds, and hemispheric Coriolis handedness.
 *
 * @module SynopticFrontParameters
 * @private
 */
import { seededRandom } from "./SeededRandom.js";

export const SYNOPTIC_CYCLONE_COUNT = 12;
export const SYNOPTIC_ANTICYCLONE_COUNT = 8;
export const SYNOPTIC_SYSTEM_COUNT =
  SYNOPTIC_CYCLONE_COUNT + SYNOPTIC_ANTICYCLONE_COUNT; // 20
export const SYNOPTIC_HEADER_FLOATS = 16; // 4 x vec4
export const SYNOPTIC_SYSTEM_FLOATS = 12; // 3 x vec4
export const SYNOPTIC_UNIFORM_FLOATS =
  SYNOPTIC_HEADER_FLOATS + SYNOPTIC_SYSTEM_COUNT * SYNOPTIC_SYSTEM_FLOATS; // 256
export const SYNOPTIC_UNIFORM_BYTES = SYNOPTIC_UNIFORM_FLOATS * 4; // 1024 bytes

// Matches JulianDate / SynopticWeatherSource J2000 UTC anchor (2000-01-01T12:00:00Z).
export const SYNOPTIC_EPOCH_MS = 946728000000;
export const SYNOPTIC_MAX_LAT_RAD = (72.0 * Math.PI) / 180.0;
const TWO_PI = Math.PI * 2.0;
const DEG_TO_RAD = Math.PI / 180.0;

export interface SynopticFrontPackOptions {
  readonly width: number;
  readonly height: number;
  readonly polarLatThresholdRad?: number;
  readonly utcMs?: number;
  readonly seed?: string | number;
  readonly timeScale?: number;
  readonly evolutionEnabled?: boolean;
}

export interface JulianDateLike {
  readonly dayNumber: number;
  readonly secondsOfDay: number;
}

/**
 * Converts a Cesium `JulianDate`-shaped object into UTC milliseconds relative to
 * Unix epoch (`1970-01-01T00:00:00Z`), falling back to `SYNOPTIC_EPOCH_MS`.
 */
export function resolveSynopticUtcMs(
  julianDate: JulianDateLike | undefined,
): number {
  if (
    !julianDate ||
    typeof julianDate.dayNumber !== "number" ||
    typeof julianDate.secondsOfDay !== "number" ||
    !Number.isFinite(julianDate.dayNumber) ||
    !Number.isFinite(julianDate.secondsOfDay)
  ) {
    return SYNOPTIC_EPOCH_MS;
  }
  // Cesium JulianDate J2000 (2000-01-01T12:00:00Z) is dayNumber 2451545,
  // secondsOfDay ~32.184 (TAI noon = 0, not 43200).
  const daysSinceJ2000 =
    julianDate.dayNumber -
    2451545 +
    (julianDate.secondsOfDay - 32.184) / 86400.0;
  return SYNOPTIC_EPOCH_MS + daysSinceJ2000 * 86400000.0;
}

function hashSeedString(seed: string | number): number {
  const text = String(seed);
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  }
  return hash >>> 0;
}

function clampLat(latRad: number): number {
  return Math.max(
    -SYNOPTIC_MAX_LAT_RAD,
    Math.min(SYNOPTIC_MAX_LAT_RAD, latRad),
  );
}

function wrapLon(lonRad: number): number {
  let wrapped = (lonRad + Math.PI) % TWO_PI;
  if (wrapped < 0.0) {
    wrapped += TWO_PI;
  }
  return wrapped - Math.PI;
}

/**
 * Packs the 1,024-byte GPU uniform block (`WeatherGenUniforms`) consumed by
 * `Compute/ProceduralWeatherMap.wgsl`.
 */
export function packSynopticFrontUniforms(
  outF32: Float32Array,
  outU32: Uint32Array,
  options: SynopticFrontPackOptions,
): void {
  const width = Math.max(1, options.width | 0);
  const height = Math.max(1, options.height | 0);
  const polarLatThresholdRad = options.polarLatThresholdRad ?? 1.03;
  const seed = options.seed ?? "cesium-synoptic-default";
  const seedHash = hashSeedString(seed);
  const evolutionEnabled = options.evolutionEnabled === true;
  const timeScale =
    typeof options.timeScale === "number" && Number.isFinite(options.timeScale)
      ? Math.max(0.0, options.timeScale)
      : 1.0;

  const rawUtcMs =
    typeof options.utcMs === "number" && Number.isFinite(options.utcMs)
      ? options.utcMs
      : SYNOPTIC_EPOCH_MS;
  const simHours = evolutionEnabled
    ? ((rawUtcMs - SYNOPTIC_EPOCH_MS) / 3600000.0) * timeScale
    : 0.0;

  // Seasonal ITCZ oscillation (+/-7 deg around equator) from calendar day-of-year.
  const yearHours = 365.2422 * 24.0;
  const dayPhase =
    ((((rawUtcMs - SYNOPTIC_EPOCH_MS) / 3600000.0) % yearHours) + yearHours) %
    yearHours;
  const seasonRad = (dayPhase / yearHours) * TWO_PI;
  // Northern summer peak (~June 21) shifts ITCZ north (~+7 deg), Jan south (~-5 deg).
  const itczLatRad = (1.5 + 6.5 * Math.sin(seasonRad - 1.35)) * DEG_TO_RAD;
  const jetPhaseRad = (((simHours * 0.018) % TWO_PI) + TWO_PI) % TWO_PI;

  // Header vec4[0..3]
  outU32[0] = width >>> 0;
  outU32[1] = height >>> 0;
  outU32[2] = SYNOPTIC_SYSTEM_COUNT >>> 0;
  outU32[3] = seedHash >>> 0;

  outF32[4] = polarLatThresholdRad;
  outF32[5] = simHours;
  outF32[6] = seasonRad;
  outF32[7] = jetPhaseRad;

  outF32[8] = itczLatRad;
  outF32[9] = 0.82; // ITCZ convective cluster strength
  outF32[10] = 0.14; // Rossby jet latitude modulation amplitude (rad)
  outF32[11] = 4.0; // Rossby planetary wave number m = 4

  outF32[12] = 1.0; // global coverage scale
  outF32[13] = evolutionEnabled ? 1.0 : 0.0;
  outF32[14] = (seedHash & 0xffff) / 65535.0;
  outF32[15] = ((seedHash >>> 16) & 0xffff) / 65535.0;

  // Pack 12 baroclinic cyclones + 8 subtropical/polar anticyclones.
  for (let i = 0; i < SYNOPTIC_SYSTEM_COUNT; i++) {
    const isCyclone = i < SYNOPTIC_CYCLONE_COUNT;
    const baseRng = seededRandom(`${seed}:sys:${i}:slot`);
    const lifetimeHours = isCyclone
      ? 78.0 + baseRng() * 66.0 // 78..144 h baroclinic lifecycle
      : 132.0 + baseRng() * 84.0; // 132..216 h high-pressure persistence
    const birthOffsetHours = baseRng() * lifetimeHours;

    // Evenly split Northern & Southern Hemispheres (half N, half S).
    const hemiSign = i % 2 === 0 ? 1.0 : -1.0;
    const ageTotal = simHours + birthOffsetHours;
    const generation = Math.floor(ageTotal / lifetimeHours);
    const lifePhase = ageTotal / lifetimeHours - generation; // [0, 1)

    // Smooth lifecycle envelope: strictly 0 at lifePhase=0 and lifePhase=1 so
    // reseeding at generation boundaries produces ZERO visual pop.
    const sinPhase = Math.max(0.0, Math.sin(Math.PI * lifePhase));
    const envelope = Math.pow(sinPhase, 0.75);

    // Deterministic per-(seed, slot, generation) parameters.
    const genRng = seededRandom(`${seed}:sys:${i}:gen:${generation}`);

    // Spread initial longitudes evenly around Earth with deterministic jitter so
    // every orbital view sees cohesive synoptic storm tracks and clear highs.
    const laneCount = isCyclone
      ? SYNOPTIC_CYCLONE_COUNT / 2
      : SYNOPTIC_ANTICYCLONE_COUNT / 2;
    const laneIdx = Math.floor(i / 2) % laneCount;
    const baseLonDeg =
      -180.0 + (laneIdx + 0.5) * (360.0 / laneCount) + (genRng() - 0.5) * 42.0;

    // Latitudes strictly clamped within [-72 deg, +72 deg] to prevent polar bunching.
    const initLatDeg = isCyclone
      ? hemiSign * (33.0 + genRng() * 24.0) // 33..57 deg mid-latitude storm track
      : hemiSign * (20.0 + genRng() * 16.0); // 20..36 deg subtropical subsidence belt

    const elapsedDays = (lifePhase * lifetimeHours) / 24.0;
    // Cyclones advect eastward with westerlies (+8..+13 deg/day) and curve poleward.
    const lonDriftDegPerDay = isCyclone
      ? 8.0 + genRng() * 5.0
      : -1.5 + genRng() * 4.5;
    const latDriftDegPerDay = isCyclone
      ? hemiSign * (1.2 + genRng() * 1.6)
      : hemiSign * (-0.3 + genRng() * 0.6);

    const lonRad = wrapLon(
      (baseLonDeg + lonDriftDegPerDay * elapsedDays) * DEG_TO_RAD,
    );
    const latRad = clampLat(
      (initLatDeg + latDriftDegPerDay * elapsedDays) * DEG_TO_RAD,
    );

    // 3D unit-sphere center + orthonormal local East tangent vector (pole-safe).
    const cosLat = Math.cos(latRad);
    const sinLat = Math.sin(latRad);
    const cosLon = Math.cos(lonRad);
    const sinLon = Math.sin(lonRad);
    const cx = cosLat * cosLon;
    const cy = cosLat * sinLon;
    const cz = sinLat;
    const ex = -sinLon;
    const ey = cosLon;
    const ez = 0.0;

    const angularRadiusRad = isCyclone
      ? (13.0 + genRng() * 7.5) * DEG_TO_RAD // ~1,450..2,280 km synoptic scale
      : (15.0 + genRng() * 8.0) * DEG_TO_RAD; // ~1,650..2,550 km clear high
    const peakStrength = isCyclone
      ? 0.78 + genRng() * 0.22
      : 0.68 + genRng() * 0.27;
    const occlusionPhase = isCyclone
      ? Math.max(0.0, Math.min(1.0, (lifePhase - 0.3) / 0.58))
      : 0.0;
    const frontCurvature = 0.65 + genRng() * 0.55;

    const base = SYNOPTIC_HEADER_FLOATS + i * SYNOPTIC_SYSTEM_FLOATS;
    // centerAndRadius: (cx, cy, cz, angularRadiusRad)
    outF32[base + 0] = cx;
    outF32[base + 1] = cy;
    outF32[base + 2] = cz;
    outF32[base + 3] = angularRadiusRad;
    // eastAndStrength: (ex, ey, ez, strength * envelope)
    outF32[base + 4] = ex;
    outF32[base + 5] = ey;
    outF32[base + 6] = ez;
    outF32[base + 7] = peakStrength * envelope;
    // meta: (hemiSign, occlusionPhase, kind [1=cyclone, -1=anticyclone], frontCurvature)
    outF32[base + 8] = hemiSign;
    outF32[base + 9] = occlusionPhase;
    outF32[base + 10] = isCyclone ? 1.0 : -1.0;
    outF32[base + 11] = frontCurvature;
  }
}
