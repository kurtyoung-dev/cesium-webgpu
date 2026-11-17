import CloudTypeProfile from "../CloudTypeProfile.js";
import { GLOBAL_WEATHER_BOUNDS, type WeatherField } from "./WeatherTypes.js";
import { polarLowPassWidth } from "./WeatherMapSeam.js";
import {
  weatherFieldLonSpan,
  weatherFieldLatSpan,
} from "./WeatherFieldGrid.js";
import {
  encodeWeatherCloudMaterial,
  type PackedWeatherCloudMaterial,
} from "./WeatherCloudMaterialCodec.js";
export {
  validPackedWeatherCloudMaterial,
  unpackWeatherCloudMaterial,
  unpackWeatherCloudOptics,
} from "./WeatherCloudMaterialCodec.js";
export type { PackedWeatherCloudMaterial } from "./WeatherCloudMaterialCodec.js";

export const WEATHER_CLOUD_MATERIAL_STRIDE = 9;

export interface MaterialTaps {
  i00: number;
  i10: number;
  i01: number;
  i11: number;
  tx: number;
  ty: number;
  v00: boolean;
  v10: boolean;
  v01: boolean;
  v11: boolean;
  weightSum: number;
}

const rows = CloudTypeProfile.PROFILES.map((profile, type) => {
  const fibre = CloudTypeProfile.getFibreMorphology(type);
  const optical = profile.baseDensity * profile.extinction;
  return [
    1,
    profile.baseDensity,
    optical,
    profile.shape === CloudTypeProfile.CloudHeightGradientShape.BILLOWY
      ? optical
      : 0,
    profile.shape === CloudTypeProfile.CloudHeightGradientShape.TOWERING_ANVIL
      ? optical
      : 0,
    optical * profile.phaseG,
    optical * fibre.strength,
    optical * fibre.strength * (fibre.anisotropy - 1),
    optical * fibre.strength * fibre.shear,
  ];
});

export function setWeatherCloudMaterial(
  values: Float32Array,
  index: number,
  type: number,
): void {
  const row = rows[type],
    offset = index * WEATHER_CLOUD_MATERIAL_STRIDE;
  if (
    !row ||
    !Number.isInteger(index) ||
    offset < 0 ||
    offset + 9 > values.length
  ) {
    throw new RangeError(
      "Cloud material cell must identify a valid genus and row.",
    );
  }
  values.set(row, offset);
}

export function mixWeatherCloudMaterial(
  values: Float32Array,
  index: number,
  type: number,
  weight: number,
): void {
  const row = rows[type],
    offset = index * WEATHER_CLOUD_MATERIAL_STRIDE;
  if (
    !row ||
    !Number.isInteger(index) ||
    offset < 0 ||
    offset + 9 > values.length ||
    !Number.isFinite(weight) ||
    weight < 0 ||
    weight > 1
  ) {
    throw new RangeError(
      "Cloud material mixture must identify a valid genus, row and weight.",
    );
  }
  for (let channel = 0; channel < 9; channel++) {
    values[offset + channel] +=
      (row[channel] - values[offset + channel]) * weight;
  }
}

export function validateWeatherCloudMaterialField(field: WeatherField): void {
  const values = field.material;
  if (values === undefined) {
    return;
  }
  if (
    !(values instanceof Float32Array) ||
    values.length !== field.gridWidth * field.gridHeight * 9
  ) {
    throw new RangeError("Cloud material moments must match the weather grid.");
  }
  for (let i = 0; i < values.length; i += 9) {
    const support = values[i],
      density = values[i + 1],
      optical = values[i + 2],
      fibre = values[i + 6];
    const epsilon = 1e-6;
    let finite = true;
    for (let channel = 0; channel < 9; channel++) {
      finite &&= Number.isFinite(values[i + channel]);
    }
    if (
      !finite ||
      support < 0 ||
      support > 1 ||
      density < 0 ||
      density > support + epsilon ||
      optical < 0 ||
      optical > density + epsilon ||
      values[i + 3] < 0 ||
      values[i + 4] < 0 ||
      values[i + 3] + values[i + 4] > optical + epsilon ||
      values[i + 5] < 0 ||
      values[i + 5] > optical + epsilon ||
      fibre < 0 ||
      fibre > optical + epsilon ||
      values[i + 7] < 0 ||
      values[i + 7] > fibre * 15 + epsilon ||
      values[i + 8] < 0 ||
      values[i + 8] > fibre + epsilon
    ) {
      throw new RangeError(
        "Cloud material moments must be finite supported physical mixtures.",
      );
    }
  }
}

export function weatherCloudMaterialGridSize(
  field: WeatherField,
  width: number,
  height: number,
  maximumWidth = 512,
): [number, number] {
  if (
    !Number.isInteger(maximumWidth) ||
    maximumWidth < 1 ||
    maximumWidth > 1440
  ) {
    throw new RangeError(
      "Cloud material resolution must be an integer from 1 to 1440.",
    );
  }
  const bounds = field.bounds ?? GLOBAL_WEATHER_BOUNDS;
  const maximumHeight = Math.floor(maximumWidth / 2) + 1;
  return [
    Math.max(
      1,
      Math.min(
        width,
        maximumWidth,
        Math.ceil(
          ((field.gridWidth * Math.PI * 2) / weatherFieldLonSpan(bounds)) *
            (1 - 1e-12),
        ),
      ),
    ),
    Math.max(
      1,
      Math.min(
        height,
        maximumHeight,
        Math.ceil(
          ((field.gridHeight * Math.PI) / weatherFieldLatSpan(bounds)) *
            (1 - 1e-12),
        ),
      ),
    ),
  ];
}

export function createWeatherCloudMaterial(
  field: WeatherField,
  width: number,
  height: number,
): Float32Array | undefined {
  validateWeatherCloudMaterialField(field);
  if (
    !field.material &&
    field.type?.length !== field.gridWidth * field.gridHeight
  ) {
    return undefined;
  }
  return new Float32Array(width * height * WEATHER_CLOUD_MATERIAL_STRIDE);
}

export function sampleWeatherCloudMaterial(
  field: WeatherField,
  taps: MaterialTaps,
  values: Float32Array,
  index: number,
): void {
  const raw = field.material;
  let known = 0,
    cloudyKnown = 0,
    cloudyAll = 0;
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
    const mass = weight * Math.max(0, Math.min(1, field.coverage[i]));
    cloudyAll += mass;
    const type = field.type?.[i];
    const amount = raw
      ? raw[i * 9]
      : Number.isInteger(type) && rows[type!] && type !== field.noDataValue
        ? 1
        : 0;
    known += weight * amount;
    cloudyKnown += mass * amount;
  }
  if (!(known > 0)) {
    return;
  }
  // Explicit moments retain the source's mixture. Scalar fractional IDs are
  // unknown; their share remains the configured material.
  const support =
    cloudyAll > 0
      ? (cloudyKnown / cloudyAll) * Math.min(1, taps.weightSum)
      : known;
  if (!(support > 0)) {
    return;
  }
  const offset = index * WEATHER_CLOUD_MATERIAL_STRIDE;
  values[offset] = support;
  const normalization = support / (cloudyKnown > 0 ? cloudyKnown : known);
  for (let k = 0; k < 4; k++) {
    const valid =
      k === 0 ? taps.v00 : k === 1 ? taps.v10 : k === 2 ? taps.v01 : taps.v11;
    if (!valid) {
      continue;
    }
    const i =
      k === 0 ? taps.i00 : k === 1 ? taps.i10 : k === 2 ? taps.i01 : taps.i11;
    const type = field.type?.[i],
      row =
        Number.isInteger(type) && type !== field.noDataValue
          ? rows[type!]
          : undefined;
    if (raw ? !(raw[i * 9] > 0) : !row) {
      continue;
    }
    let weight =
      (k % 2 === 0 ? 1 - taps.tx : taps.tx) * (k < 2 ? 1 - taps.ty : taps.ty);
    if (cloudyKnown > 0) {
      weight *= Math.max(0, Math.min(1, field.coverage[i]));
    }
    for (let channel = 1; channel < WEATHER_CLOUD_MATERIAL_STRIDE; channel++) {
      values[offset + channel] +=
        (raw ? raw[i * 9 + channel] : row![channel]) * weight * normalization;
    }
  }
}

function filterWeatherCloudMoments(
  values: Float32Array,
  width: number,
  height: number,
  coverage: Uint8Array,
  stride: number,
): boolean {
  const mass = new Float64Array(width + 1),
    support = new Float64Array(width + 1);
  const weighted = new Float64Array(width + 1),
    ordinary = new Float64Array(width + 1);
  let observed = false;
  for (let y = 0; y < height; y++) {
    const kernel = polarLowPassWidth(y, height, width),
      radius = (kernel - 1) / 2;
    const row = y * width * stride;
    mass[0] = support[0] = 0;
    for (let x = 0; x < width; x++) {
      const amount = values[row + x * stride];
      observed ||= amount > 0;
      support[x + 1] = support[x] + amount;
      mass[x + 1] = mass[x] + amount * coverage[(y * width + x) * 4];
    }
    if (kernel <= 1) {
      continue;
    }
    const sum = (prefix: Float64Array, x: number): number => {
      const lo = x - radius,
        hi = x + radius;
      return kernel >= width
        ? prefix[width]
        : lo < 0
          ? prefix[width] - prefix[lo + width] + prefix[hi + 1]
          : hi >= width
            ? prefix[width] - prefix[lo] + prefix[hi + 1 - width]
            : prefix[hi + 1] - prefix[lo];
    };
    for (let channel = 1; channel < stride; channel++) {
      weighted[0] = ordinary[0] = 0;
      for (let x = 0; x < width; x++) {
        const value = values[row + x * stride + channel];
        ordinary[x + 1] = ordinary[x] + value;
        weighted[x + 1] = weighted[x] + value * coverage[(y * width + x) * 4];
      }
      for (let x = 0; x < width; x++) {
        const offset = row + x * stride,
          amount = values[offset];
        if (!(amount > 0)) {
          continue;
        }
        const cloudy = sum(mass, x),
          total = sum(support, x);
        values[offset + channel] =
          amount *
          (cloudy > 0 ? sum(weighted, x) / cloudy : sum(ordinary, x) / total);
      }
    }
  }
  return observed;
}

export function finishWeatherCloudMaterial(
  values: Float32Array,
  width: number,
  height: number,
  coverage: Uint8Array,
  optics?: Float32Array,
): PackedWeatherCloudMaterial | undefined {
  if (
    !filterWeatherCloudMoments(
      values,
      width,
      height,
      coverage,
      WEATHER_CLOUD_MATERIAL_STRIDE,
    )
  ) {
    return undefined;
  }
  if (optics) {
    filterWeatherCloudMoments(optics, width, height, coverage, 2);
  }
  return encodeWeatherCloudMaterial(values, width, height, optics);
}
