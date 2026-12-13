/**
 * Four-altitude Black Marble night-light dome skyglow registry. Maintains a
 * lightweight spatial radiator list so WebGPU and WebGL2 post-process shaders
 * can evaluate multi-altitude warm sodium / LED urban scattering halos in city
 * haze and low cloud decks without touching shader-define bit budgets.
 *
 * @module BlackMarbleSkyGlow
 */

export interface SkyGlowContributor {
  readonly positionWC: {
    readonly x: number;
    readonly y: number;
    readonly z: number;
  };
  readonly radiusMeters: number;
  readonly radiance: number;
  readonly warmFraction: number;
}

// Up to 8 active nearby city domes sorted by view-relative influence per frame.
export const MAX_SKYGLOW_CONTRIBUTORS = 8;

export const ALTITUDE_SCATTER_WEIGHTS: readonly [
  number,
  number,
  number,
  number,
] = Object.freeze([1.0, 0.68, 0.34, 0.09]);

export const ALTITUDE_KERNELS_METERS: readonly [
  number,
  number,
  number,
  number,
] = Object.freeze([0.0, 1500.0, 4500.0, 15000.0]);

export function computeAltitudeAttenuation(altitudeMeters: number): number {
  const h = Math.max(0.0, altitudeMeters);
  if (h <= ALTITUDE_KERNELS_METERS[1]) {
    const t = h / ALTITUDE_KERNELS_METERS[1];
    return (
      ALTITUDE_SCATTER_WEIGHTS[0] +
      (ALTITUDE_SCATTER_WEIGHTS[1] - ALTITUDE_SCATTER_WEIGHTS[0]) * t
    );
  }
  if (h <= ALTITUDE_KERNELS_METERS[2]) {
    const t =
      (h - ALTITUDE_KERNELS_METERS[1]) /
      (ALTITUDE_KERNELS_METERS[2] - ALTITUDE_KERNELS_METERS[1]);
    return (
      ALTITUDE_SCATTER_WEIGHTS[1] +
      (ALTITUDE_SCATTER_WEIGHTS[2] - ALTITUDE_SCATTER_WEIGHTS[1]) * t
    );
  }
  if (h <= ALTITUDE_KERNELS_METERS[3]) {
    const t =
      (h - ALTITUDE_KERNELS_METERS[2]) /
      (ALTITUDE_KERNELS_METERS[3] - ALTITUDE_KERNELS_METERS[2]);
    return (
      ALTITUDE_SCATTER_WEIGHTS[2] +
      (ALTITUDE_SCATTER_WEIGHTS[3] - ALTITUDE_SCATTER_WEIGHTS[2]) * t
    );
  }
  return (
    ALTITUDE_SCATTER_WEIGHTS[3] *
    Math.exp(-(h - ALTITUDE_KERNELS_METERS[3]) / 12000.0)
  );
}

/**
 * Packs top 8 camera-relative RTE skyglow emitters into `outFloat64` (`MAX_SKYGLOW_CONTRIBUTORS * 4` floats).
 */
export function packSkyGlowContributorsRTE(
  contributors: ReadonlyArray<SkyGlowContributor> | undefined | null,
  cameraPositionWC: {
    readonly x: number;
    readonly y: number;
    readonly z: number;
  },
  out: Float32Array,
): number {
  out.fill(0.0);
  if (!contributors || contributors.length === 0) {
    return 0;
  }
  const scored: Array<{
    score: number;
    c: SkyGlowContributor;
    dx: number;
    dy: number;
    dz: number;
  }> = [];
  for (let i = 0; i < contributors.length; i++) {
    const c = contributors[i];
    if (
      !c ||
      !Number.isFinite(c.radiance) ||
      c.radiance <= 0.0 ||
      !Number.isFinite(c.radiusMeters) ||
      c.radiusMeters <= 0.0
    ) {
      continue;
    }
    const dx = c.positionWC.x - cameraPositionWC.x;
    const dy = c.positionWC.y - cameraPositionWC.y;
    const dz = c.positionWC.z - cameraPositionWC.z;
    const d2 = dx * dx + dy * dy + dz * dz;
    const r2 = c.radiusMeters * c.radiusMeters;
    const score = (c.radiance * r2) / Math.max(d2, r2 * 0.25);
    scored.push({ score, c, dx, dy, dz });
  }
  scored.sort((a, b) => b.score - a.score);
  const count = Math.min(MAX_SKYGLOW_CONTRIBUTORS, scored.length);
  for (let i = 0; i < count; i++) {
    const item = scored[i];
    const base = i * 4;
    const wf =
      typeof item.c.warmFraction === "number" &&
      Number.isFinite(item.c.warmFraction)
        ? item.c.warmFraction
        : 0.75;
    out[base] = item.dx;
    out[base + 1] = item.dy;
    out[base + 2] = item.dz;
    out[base + 3] = item.c.radiance * (wf >= 0.0 ? 1.0 : -1.0);
  }
  return count;
}

export default {
  MAX_SKYGLOW_CONTRIBUTORS,
  ALTITUDE_SCATTER_WEIGHTS,
  ALTITUDE_KERNELS_METERS,
  computeAltitudeAttenuation,
  packSkyGlowContributorsRTE,
};
