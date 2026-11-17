import {
  encodeCloudOpticalCoefficient,
  decodeCloudOpticalCoefficient,
} from "./WeatherCloudOptics.js";

export interface PackedWeatherCloudMaterial {
  readonly width: number;
  readonly height: number;
  // Three RGBA8 planes: support/density16/extinction-low,
  // extinction-high/billowy/tower/phase-low, phase-high/fibre/stretch/shear.
  // An optional fourth plane holds log16 mean extinction per metre and support16.
  readonly bytes: Uint8Array;
}

const clamp = (value: number): number => Math.max(0, Math.min(1, value));
const byte = (value: number): number => Math.round(clamp(value) * 255);
const word = (value: number): number => Math.round(clamp(value) * 65535);

export function encodeWeatherCloudMaterial(
  values: Float32Array,
  width: number,
  height: number,
  optics?: Float32Array,
): PackedWeatherCloudMaterial {
  const count = width * height,
    plane = count * 4;
  if (
    optics &&
    (!(optics instanceof Float32Array) || optics.length !== count * 2)
  ) {
    throw new RangeError("Cloud optical moments must match the material grid.");
  }
  const planes = optics?.some((value, index) => index % 2 === 0 && value > 0)
    ? 4
    : 3;
  const bytes = new Uint8Array(plane * planes);
  for (let i = 0; i < count; i++) {
    const source = i * 9,
      a = i * 4,
      b = plane + a,
      c = plane * 2 + a;
    const support = values[source],
      densityMass = values[source + 1],
      opticalMass = values[source + 2];
    if (optics) {
      const known = optics[i * 2],
        mass = optics[i * 2 + 1];
      if (
        !Number.isFinite(known) ||
        known < 0 ||
        known > 1 ||
        !Number.isFinite(mass) ||
        mass < 0 ||
        (known === 0 && mass !== 0)
      ) {
        throw new RangeError(
          "Cloud optical moments must be finite supported extinction.",
        );
      }
      if (known > 0) {
        const coefficient = encodeCloudOpticalCoefficient(mass / known),
          observed = word(known),
          d = plane * 3 + a;
        bytes[d] = coefficient & 255;
        bytes[d + 1] = coefficient >>> 8;
        bytes[d + 2] = observed & 255;
        bytes[d + 3] = observed >>> 8;
      }
    }
    bytes[a] = byte(support);
    if (bytes[a] === 0) {
      continue;
    }
    const density = word(densityMass / support);
    const extinction = word(densityMass > 0 ? opticalMass / densityMass : 0);
    const phase = word(opticalMass > 0 ? values[source + 5] / opticalMass : 0);
    bytes[a + 1] = density & 255;
    bytes[a + 2] = density >>> 8;
    bytes[a + 3] = extinction & 255;
    bytes[b] = extinction >>> 8;
    bytes[b + 1] = byte(opticalMass > 0 ? values[source + 3] / opticalMass : 0);
    bytes[b + 2] = Math.min(
      255 - bytes[b + 1],
      byte(opticalMass > 0 ? values[source + 4] / opticalMass : 0),
    );
    bytes[b + 3] = phase & 255;
    bytes[c] = phase >>> 8;
    const fibreMass = values[source + 6];
    bytes[c + 1] = byte(opticalMass > 0 ? fibreMass / opticalMass : 0);
    bytes[c + 2] = byte(
      fibreMass > 0 ? values[source + 7] / fibreMass / 15 : 0,
    );
    bytes[c + 3] = byte(fibreMass > 0 ? values[source + 8] / fibreMass : 0);
  }
  return Object.freeze({ width, height, bytes });
}

export function validPackedWeatherCloudMaterial(
  value: PackedWeatherCloudMaterial | undefined,
  maximumWidth = 1440,
  maximumHeight = 721,
): boolean {
  return (
    value !== undefined &&
    value !== null &&
    value.bytes instanceof Uint8Array &&
    Number.isSafeInteger(value.width) &&
    Number.isSafeInteger(value.height) &&
    value.width > 0 &&
    value.height > 0 &&
    value.width <= Math.min(1440, maximumWidth) &&
    value.height <= Math.min(721, maximumHeight) &&
    (value.bytes.length === value.width * value.height * 12 ||
      value.bytes.length === value.width * value.height * 16)
  );
}

export function unpackWeatherCloudOptics(
  value: PackedWeatherCloudMaterial,
): Float32Array | undefined {
  if (!validPackedWeatherCloudMaterial(value)) {
    throw new RangeError("Invalid packed cloud material.");
  }
  const count = value.width * value.height;
  if (value.bytes.length !== count * 16) {
    return undefined;
  }
  const result = new Float32Array(count * 2);
  for (let i = 0; i < count; i++) {
    const offset = count * 12 + i * 4,
      bytes = value.bytes;
    const support = (bytes[offset + 2] + bytes[offset + 3] * 256) / 65535;
    result[i * 2] = support;
    result[i * 2 + 1] =
      support *
      decodeCloudOpticalCoefficient(bytes[offset] + bytes[offset + 1] * 256);
  }
  return result;
}

export function unpackWeatherCloudMaterial(
  value: PackedWeatherCloudMaterial,
): Float32Array {
  if (!validPackedWeatherCloudMaterial(value)) {
    throw new RangeError("Invalid packed cloud material.");
  }
  const count = value.width * value.height,
    plane = count * 4,
    bytes = value.bytes;
  const values = new Float32Array(count * 9);
  for (let i = 0; i < count; i++) {
    const a = i * 4,
      b = plane + a,
      c = plane * 2 + a,
      target = i * 9;
    const support = bytes[a] / 255;
    if (!(support > 0)) {
      continue;
    }
    const density = (bytes[a + 1] + bytes[a + 2] * 256) / 65535;
    const extinction = (bytes[a + 3] + bytes[b] * 256) / 65535;
    const opticalMass = support * density * extinction;
    const fibreMass = (opticalMass * bytes[c + 1]) / 255;
    values[target] = support;
    values[target + 1] = support * density;
    values[target + 2] = opticalMass;
    values[target + 3] = (opticalMass * bytes[b + 1]) / 255;
    values[target + 4] = (opticalMass * bytes[b + 2]) / 255;
    values[target + 5] =
      (opticalMass * (bytes[b + 3] + bytes[c] * 256)) / 65535;
    values[target + 6] = fibreMass;
    values[target + 7] = ((fibreMass * bytes[c + 2]) / 255) * 15;
    values[target + 8] = (fibreMass * bytes[c + 3]) / 255;
  }
  return values;
}
