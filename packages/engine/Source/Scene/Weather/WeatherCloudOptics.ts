import type { WeatherField } from "./WeatherTypes.js";
import type { MaterialTaps } from "./WeatherCloudMaterial.js";

export function encodeCloudOpticalCoefficient(value: number): number {
  const encoded = Math.round(Math.log2(1 + value * 1048576) * 1024);
  if (!Number.isFinite(value) || value < 0 || encoded > 65535) {
    throw new RangeError(
      "Cloud extinction must be finite, nonnegative and representable.",
    );
  }
  return encoded;
}

export function decodeCloudOpticalCoefficient(value: number): number {
  return (Math.pow(2, value / 1024) - 1) / 1048576;
}

export function createWeatherCloudOptics(
  field: WeatherField,
  width: number,
  height: number,
): Float32Array | undefined {
  if (field.opticalDepth === undefined) {
    return undefined;
  }
  const count = field.gridWidth * field.gridHeight;
  if (
    !(field.opticalDepth instanceof Float32Array) ||
    field.opticalDepth.length !== count
  ) {
    throw new RangeError("Cloud optical depth must match the weather grid.");
  }
  if (!field.baseMeters || !field.topMeters) {
    return undefined;
  }
  if (field.baseMeters.length !== count || field.topMeters.length !== count) {
    throw new RangeError(
      "Cloud optical depth requires matching physical heights.",
    );
  }
  return new Float32Array(width * height * 2);
}

export function sampleWeatherCloudOptics(
  field: WeatherField,
  taps: MaterialTaps,
  values: Float32Array,
  index: number,
): void {
  let all = 0,
    known = 0,
    mass = 0,
    ordinary = 0,
    ordinaryKnown = 0;
  for (let k = 0; k < 4; k++) {
    const valid =
      k === 0 ? taps.v00 : k === 1 ? taps.v10 : k === 2 ? taps.v01 : taps.v11;
    if (!valid) {
      continue;
    }
    const i =
      k === 0 ? taps.i00 : k === 1 ? taps.i10 : k === 2 ? taps.i01 : taps.i11;
    const weight =
      (k % 2 === 0 ? 1 - taps.tx : taps.tx) * (k < 2 ? 1 - taps.ty : taps.ty);
    const cloudy = weight * Math.max(0, Math.min(1, field.coverage[i]));
    all += cloudy;
    const tau = field.opticalDepth![i],
      bottom = field.baseMeters![i],
      top = field.topMeters![i];
    if (
      !Number.isFinite(tau) ||
      tau < 0 ||
      !Number.isFinite(bottom) ||
      !Number.isFinite(top) ||
      top <= bottom
    ) {
      continue;
    }
    // Clear observations carry known zero extinction, regardless of a stale
    // optical value in the source cell.
    const coefficient = field.coverage[i] > 0 ? tau / (top - bottom) : 0;
    known += cloudy;
    mass += cloudy * coefficient;
    ordinaryKnown += weight;
    ordinary += weight * coefficient;
  }
  const support =
    all > 0 ? (known / all) * Math.min(1, taps.weightSum) : ordinaryKnown;
  values[index * 2] = support;
  values[index * 2 + 1] =
    support *
    (all > 0
      ? mass / Math.max(known, 1e-30)
      : ordinary / Math.max(ordinaryKnown, 1e-30));
}
