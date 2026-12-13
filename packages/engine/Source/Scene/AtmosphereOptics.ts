/**
 * Backend-agnostic physical atmosphere optics constants and analytical
 * reference functions for Cesium WebGPU atmospheric rendering.
 *
 * Keeps shared analytical formulas (King's factor depolarization, Bennett
 * 1982 horizon refraction, Hillaire 2020 geometric series multiple scattering,
 * orbital O I 557.7/630.0 nm limb airglow, zodiacal light/Gegenschein, and
 * Bodhaine 1999 Rayleigh coefficients) independent of any GPU backend.
 *
 * @private
 * @module AtmosphereOptics
 */

/**
 * Standard dry-air King depolarization factor parameter `rho_n` (~0.0279)
 * per Bodhaine et al. (1999), "On Rayleigh Optical Depth Calculations".
 *
 * @type {number}
 */
export const STANDARD_AIR_DEPOLARIZATION = 0.0279;

/**
 * Bodhaine et al. (1999) sea-level standard dry-air Rayleigh scattering
 * coefficients (per metre) at 680 nm, 550 nm, and 440 nm including King's
 * depolarization factor.
 *
 * @type {{ readonly x: number; readonly y: number; readonly z: number }}
 */
export const BODHAINE_RAYLEIGH_COEFFICIENTS = Object.freeze({
  x: 5.802e-6,
  y: 13.558e-6,
  z: 33.1e-6,
});

/**
 * Default Earth Lambertian bond ground albedo used for multiple-scattering
 * ground-bounce closure (Hillaire 2020).
 *
 * @type {number}
 */
export const EARTH_DEFAULT_GROUND_ALBEDO = 0.3;

const PI = Math.PI;

/**
 * Rayleigh scattering phase function with King's depolarization factor
 * `rhoN` (`rhoN = 0` reduces identically to `3/(16*pi)*(1 + cos^2(theta))`):
 *   gamma = rhoN / (2 - rhoN)
 *   P(cosTheta) = 3 / (16 * pi * (1 + 2 * gamma)) * ((1 + 3 * gamma) + (1 - gamma) * cosTheta^2)
 * Integrates over the unit sphere to 1.0 for every `rhoN in [0, 1)`.
 *
 * @param {number} cosAngle Cosine of the scattering angle.
 * @param {number} [rhoN=STANDARD_AIR_DEPOLARIZATION] Depolarization factor.
 * @returns {number} Normalized Rayleigh phase function value (sr^-1).
 */
export function rayleighPhaseWithDepolarization(
  cosAngle: number,
  rhoN: number = STANDARD_AIR_DEPOLARIZATION,
): number {
  const clampedRho = Math.max(0.0, Math.min(0.95, rhoN));
  const gamma = clampedRho / (2.0 - clampedRho);
  const norm = 3.0 / (16.0 * PI * (1.0 + 2.0 * gamma));
  return norm * (1.0 + 3.0 * gamma + (1.0 - gamma) * cosAngle * cosAngle);
}

/**
 * Bennett (1982) empirical atmospheric refraction shift (radians), attenuated
 * by exponential pressure scale height (`8500` m) with observer altitude and
 * vanishing above `89.9` degrees apparent elevation.
 *
 * Returns a positive downward bend in radians (~`34.4'` at `0°` sea-level
 * horizon, ~`1.0'` at `45°` elevation).
 *
 * @param {number} apparentElevationRad Apparent elevation above horizontal (radians).
 * @param {number} [altitudeMeters=0] Observer altitude above surface (metres).
 * @returns {number} Refraction deflection angle in radians.
 */
export function bennettRefractionRadians(
  apparentElevationRad: number,
  altitudeMeters: number = 0.0,
): number {
  const elevDeg = (apparentElevationRad * 180.0) / PI;
  if (elevDeg >= 89.9 || elevDeg < -2.5) {
    return 0.0;
  }
  const hSafe = Math.max(-2.0, elevDeg);
  const argDeg = hSafe + 10.3 / (hSafe + 5.11);
  const tanArg = Math.tan((argDeg * PI) / 180.0);
  if (!(tanArg > 1e-6)) {
    return 0.0;
  }
  const arcminutes = Math.max(0.0, 1.02 / tanArg);
  const pressureScale = Math.exp(-Math.max(0.0, altitudeMeters) / 8500.0);
  return (((arcminutes / 60.0) * PI) / 180.0) * pressureScale;
}

/**
 * Closes Hillaire (2020) infinite isotropic multi-scattering geometric series:
 *   psi_ms = L_2nd * (1 + f_ms + f_ms^2 + ...) = L_2nd / (1 - min(f_ms, 0.95)).
 *
 * @param {number} secondOrder Second-order scattered radiance `L_2nd`.
 * @param {number} fMs Single-scatter transfer factor `f_ms`.
 * @returns {number} Infinite-order multi-scattered contribution.
 */
export function hillaireMultiScatterSeries(
  secondOrder: number,
  fMs: number,
): number {
  const boundedF = Math.min(Math.max(fMs, 0.0), 0.95);
  return secondOrder / Math.max(1.0 - boundedF, 0.05);
}

/**
 * Evaluates Gaussian-profile orbital limb atomic oxygen airglow emission weights:
 *   - O I `557.7 nm` mesopause green line centered at `95 km` (`sigma = 9 km`)
 *   - O I `630.0 nm` thermosphere red line centered at `240 km` (`sigma = 35 km`)
 *
 * @param {number} tangentAltitudeMeters Ray tangent height above the surface (metres).
 * @returns {{ green5577: number; red6300: number }} Dimensionless band weights in `[0, 1]`.
 */
export function evaluateLimbAirglowProfile(tangentAltitudeMeters: number): {
  green5577: number;
  red6300: number;
} {
  const dzGreen = (tangentAltitudeMeters - 95000.0) / 9000.0;
  const dzRed = (tangentAltitudeMeters - 240000.0) / 35000.0;
  return {
    green5577: Math.exp(-0.5 * dzGreen * dzGreen),
    red6300: Math.exp(-0.5 * dzRed * dzRed),
  };
}

/**
 * Photometric angular distribution for zodiacal light along the ecliptic cone
 * and the antisolar Gegenschein enhancement near opposition (`cosElong -> -1`).
 *
 * @param {number} cosElongation Cosine of view-to-sun angular elongation `dot(viewDir, sunDir)`.
 * @param {number} sinEclipticLatitude Sine of ecliptic latitude `dot(viewDir, eclipticNorth)`.
 * @returns {number} Relative zodiacal radiance factor (>= 0).
 */
export function evaluateZodiacalRadiance(
  cosElongation: number,
  sinEclipticLatitude: number,
): number {
  const absLat = Math.abs(sinEclipticLatitude);
  const eclipticBand = Math.exp(-absLat * absLat * 14.0);
  const sunward = Math.max(0.0, cosElongation);
  const cone = Math.pow(sunward, 3.0) * eclipticBand * 0.85;
  const antisolar = Math.max(0.0, -cosElongation - 0.85) / 0.15;
  const gegenschein =
    antisolar * antisolar * Math.exp(-absLat * absLat * 45.0) * 0.35;
  return 0.04 * eclipticBand + cone + gegenschein;
}

export default {
  STANDARD_AIR_DEPOLARIZATION,
  BODHAINE_RAYLEIGH_COEFFICIENTS,
  EARTH_DEFAULT_GROUND_ALBEDO,
  rayleighPhaseWithDepolarization,
  bennettRefractionRadians,
  hillaireMultiScatterSeries,
  evaluateLimbAirglowProfile,
  evaluateZodiacalRadiance,
};
