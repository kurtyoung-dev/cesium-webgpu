/// <reference types="@webgpu/types" />
/**
 * Live physical Rayleigh + Mie atmospheric sky-dome reflection probe for
 * `OceanSurface.wgsl` (`oceanAtmo.octSkyRow0..3`, `octSkyZenithTint`,
 * `octSkyHorizonTint`).
 *
 * When procedural clouds do not already supply `_octSkyProbe`, this zero-alloc
 * helper evaluates a 16-lobe octahedral hemisphere from the live `UniformState`
 * sun direction, camera local ENU frame, and synoptic cloud cover so water
 * Fresnel reflections mirror true azure zeniths, golden-hour Mie horizons,
 * twilight gradients, and overcast sky domes instead of a flat constant blue.
 *
 * @private
 */

const OCT_GRID = 4;
const OCT_INV_MAX = 1.0 / (OCT_GRID - 1);

function clamp01(v: number): number {
  return v <= 0.0 ? 0.0 : v >= 1.0 ? 1.0 : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3.0 - 2.0 * t);
}

function mix(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/**
 * Populate floats `24..47` of the `OceanAtmosphereUniforms` staging buffer
 * (`octSkyRow0..3`, `octSkyZenithTint`, `octSkyHorizonTint`) directly from the
 * live sun vector and camera ENU frame.
 *
 * Returns `false` (leaving `ad[24..47]` zeroed) when the sun or camera position
 * is missing or degenerate (e.g. minimal headless unit-test harnesses).
 */
export function packLiveAtmosphericOceanSkyProbe(
  sunDirWC: { x: number; y: number; z: number } | null | undefined,
  camPosWC: { x: number; y: number; z: number } | null | undefined,
  cloudCoverage: number,
  ad: Float32Array,
): boolean {
  if (!sunDirWC || !camPosWC) {
    return false;
  }
  const cx = camPosWC.x;
  const cy = camPosWC.y;
  const cz = camPosWC.z;
  const cLen = Math.hypot(cx, cy, cz);
  const sx = sunDirWC.x;
  const sy = sunDirWC.y;
  const sz = sunDirWC.z;
  const sLen = Math.hypot(sx, sy, sz);
  if (!(cLen > 1.0) || !(sLen > 1.0e-5)) {
    return false;
  }

  // Local ENU basis at the camera position.
  const ux = cx / cLen;
  const uy = cy / cLen;
  const uz = cz / cLen;

  let ex: number;
  let ey: number;
  let ez: number;
  if (Math.abs(uz) > 0.999) {
    ex = 1.0;
    ey = 0.0;
    ez = 0.0;
  } else {
    const invH = 1.0 / Math.hypot(-uy, ux);
    ex = -uy * invH;
    ey = ux * invH;
    ez = 0.0;
  }
  const nx = uy * ez - uz * ey;
  const ny = uz * ex - ux * ez;
  const nz = ux * ey - uy * ex;

  // Normalized sun direction in local ENU coordinates.
  const sdx = sx / sLen;
  const sdy = sy / sLen;
  const sdz = sz / sLen;
  const sunE = sdx * ex + sdy * ey + sdz * ez;
  const sunN = sdx * nx + sdy * ny + sdz * nz;
  const sunU = sdx * ux + sdy * uy + sdz * uz;

  const cov = clamp01(Number.isFinite(cloudCoverage) ? cloudCoverage : 0.0);
  const dayW = smoothstep(-0.06, 0.24, sunU);
  const goldenW =
    smoothstep(-0.08, 0.08, sunU) * (1.0 - smoothstep(0.14, 0.44, sunU));
  const twiW =
    smoothstep(-0.22, -0.02, sunU) * (1.0 - smoothstep(0.02, 0.16, sunU));

  // Physical Rayleigh zenith color (deep atmospheric cobalt at midday,
  // sapphire at golden hour, midnight indigo at night).
  let zR = mix(0.015, 0.16, dayW) + 0.06 * goldenW + 0.05 * twiW;
  let zG = mix(0.032, 0.44, dayW) + 0.08 * goldenW + 0.03 * twiW;
  let zB = mix(0.078, 0.88, dayW) - 0.12 * goldenW + 0.06 * twiW;

  // Physical Mie + Rayleigh horizon color (luminous cyan-azure at midday,
  // warm amber-gold at golden hour, rose-ember at civil twilight).
  let hR = mix(0.026, 0.56, dayW) + 0.58 * goldenW + 0.38 * twiW;
  let hG = mix(0.048, 0.8, dayW) + 0.22 * goldenW + 0.14 * twiW;
  let hB = mix(0.105, 0.98, dayW) - 0.28 * goldenW + 0.08 * twiW;

  // Overcast cloud-deck desaturation shifts sky dome toward luminous silver-slate.
  const overcastMix = cov * 0.58;
  const overcastLum = mix(0.04, 0.62, dayW) + 0.14 * goldenW;
  zR = mix(zR, overcastLum * 0.92, overcastMix);
  zG = mix(zG, overcastLum * 0.98, overcastMix);
  zB = mix(zB, overcastLum * 1.08, overcastMix);
  hR = mix(hR, overcastLum * 1.04, overcastMix);
  hG = mix(hG, overcastLum * 1.06, overcastMix);
  hB = mix(hB, overcastLum * 1.12, overcastMix);

  // Fill 4x4 octahedral hemisphere directional radiance weights matching
  // `sampleOceanOctSkyProbe` in OceanSurface.wgsl.
  const clearSunGate = (1.0 - cov * 0.68) * smoothstep(-0.1, 0.12, sunU);
  const mieStrength = (0.34 + 0.52 * goldenW) * clearSunGate;
  const g = 0.62;
  const g2 = g * g;
  const hgNorm = (1.0 - g2) / 4.0;

  for (let gy = 0; gy < OCT_GRID; ++gy) {
    const nyOct = gy * OCT_INV_MAX * 2.0 - 1.0;
    for (let gx = 0; gx < OCT_GRID; ++gx) {
      const nxOct = gx * OCT_INV_MAX * 2.0 - 1.0;
      const uOct = Math.max(0.0, 1.0 - Math.abs(nxOct) - Math.abs(nyOct));
      const invLen = 1.0 / Math.max(Math.hypot(nxOct, nyOct, uOct), 1.0e-5);
      const de = nxOct * invLen;
      const dn = nyOct * invLen;
      const du = uOct * invLen;

      // Natural limb-brightened horizon vs crisp deep zenith.
      const horizonLift = Math.pow(1.0 - clamp01(du), 1.55);
      let weight = 0.86 + 0.3 * horizonLift;

      // Directional Mie solar aureole along the sun's live azimuth & elevation.
      if (mieStrength > 1.0e-4) {
        const cosTheta = de * sunE + dn * sunN + du * sunU;
        const denom = Math.max(1.0 + g2 - 2.0 * g * cosTheta, 0.08);
        const hg = hgNorm / (denom * Math.sqrt(denom));
        weight += Math.min(hg, 2.2) * mieStrength * (0.45 + 0.55 * horizonLift);
      }

      ad[24 + gy * OCT_GRID + gx] = weight;
    }
  }

  ad[40] = zR;
  ad[41] = zG;
  ad[42] = zB;
  ad[43] = 0.86; // blendWeight into OceanSurface Fresnel reflection
  ad[44] = hR;
  ad[45] = hG;
  ad[46] = hB;
  ad[47] = cov;
  return true;
}
