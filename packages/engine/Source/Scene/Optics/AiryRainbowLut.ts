/**
 * Precomputed wave-optical Airy spectral interference LUT (256x4 rgba16float-ready
 * Float32/Uint16 table) for physical primary (~42 deg), secondary (~51 deg),
 * Alexander's dark band, and supernumerary rainbow arcs parameterized by
 * scattering angle in [38 deg, 54 deg] and droplet radius in [0.1 mm, 1.5 mm].
 *
 * @module AiryRainbowLut
 */

export const AIRY_LUT_ANGLE_BINS = 256;
export const AIRY_LUT_RADIUS_ROWS = 4;

/**
 * Evaluates a fast spectral Airy interference envelope for wavelength `lambdaNm`
 * and droplet radius `radiusMm` at antisolar angle `angleDeg`.
 */
export function evaluateSpectralAiryFringe(
  angleDeg: number,
  radiusMm: number,
  lambdaNm: number,
  secondary: boolean,
): number {
  const bowCenterDeg = secondary
    ? 51.5 - (lambdaNm - 550.0) * 0.0095
    : 41.6 + (lambdaNm - 550.0) * 0.0095;
  const x = secondary ? angleDeg - bowCenterDeg : bowCenterDeg - angleDeg;
  // Width scales inversely with (radius / lambda)^(2/3)
  const scale = Math.pow(Math.max(radiusMm, 0.08) * (550.0 / lambdaNm), 0.6667);
  const z = x * 1.45 * scale;
  if (z < -2.2) {
    return Math.exp(-1.1 * (z + 2.2) * (z + 2.2)) * 0.02;
  }
  if (z <= 1.2) {
    // Main Airy rainbow peak around z ~ 0.1..0.8
    const t = z - 0.15;
    return Math.exp(-1.55 * t * t) * (secondary ? 0.38 : 1.0);
  }
  // Damped supernumerary oscillation fringes on inner side of primary / outer of secondary
  const phase = 1.15 * Math.pow(z, 1.5) - Math.PI * 0.25;
  const cosTerm = Math.cos(phase);
  const airySq = (cosTerm * cosTerm) / Math.sqrt(Math.max(z, 0.25));
  return Math.min(
    1.0,
    airySq * Math.exp(-0.18 * (z - 1.2)) * (secondary ? 0.28 : 0.82),
  );
}

/**
 * Generates a 256x4 RGBA Float32Array spectral LUT across droplet radii
 * [0.15, 0.45, 0.90, 1.45] mm and angles [38, 54] deg.
 * `.rgb` carries CIE-weighted primary+secondary radiance; `.a` carries
 * Alexander's dark band darkening weight between 42.5 and 50.5 deg.
 */
export function buildAiryRainbowLutData(): Float32Array {
  const radii = [0.15, 0.45, 0.9, 1.45];
  const data = new Float32Array(AIRY_LUT_ANGLE_BINS * AIRY_LUT_RADIUS_ROWS * 4);
  for (let row = 0; row < AIRY_LUT_RADIUS_ROWS; row++) {
    const rMm = radii[row];
    for (let col = 0; col < AIRY_LUT_ANGLE_BINS; col++) {
      const u = col / (AIRY_LUT_ANGLE_BINS - 1);
      const deg = 38.0 + u * 16.0;
      const red =
        evaluateSpectralAiryFringe(deg, rMm, 635.0, false) +
        evaluateSpectralAiryFringe(deg, rMm, 635.0, true);
      const green =
        evaluateSpectralAiryFringe(deg, rMm, 535.0, false) +
        evaluateSpectralAiryFringe(deg, rMm, 535.0, true);
      const blue =
        evaluateSpectralAiryFringe(deg, rMm, 455.0, false) +
        evaluateSpectralAiryFringe(deg, rMm, 455.0, true);
      // Alexander's dark band attenuation between ~42.8 deg and ~50.2 deg
      const bandCenter = 46.5;
      const bandDist = Math.abs(deg - bandCenter) / 3.7;
      const darkBand =
        bandDist < 1.0 ? 0.14 * (1.0 - bandDist * bandDist) : 0.0;
      const idx = (row * AIRY_LUT_ANGLE_BINS + col) * 4;
      data[idx] = red;
      data[idx + 1] = green;
      data[idx + 2] = blue;
      data[idx + 3] = darkBand;
    }
  }
  return data;
}

export default {
  AIRY_LUT_ANGLE_BINS,
  AIRY_LUT_RADIUS_ROWS,
  evaluateSpectralAiryFringe,
  buildAiryRainbowLutData,
};
