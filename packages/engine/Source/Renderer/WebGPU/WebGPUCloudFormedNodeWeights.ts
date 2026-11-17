import {
  cloudFormedGridSizeIsRepresentable,
  cloudFormedNodeCenterIsRepresentable,
} from "./WebGPUCloudFormedNodePrecision.js";

export function validCloudFormedDomain(domain: readonly number[]): boolean {
  // Canonical origins avoid large periodic offsets in the f32 weather-node layout.
  return (
    domain.length === 4 &&
    domain.every(Number.isFinite) &&
    domain[0] >= 0 &&
    domain[0] < 1 &&
    domain[1] >= 0 &&
    domain[2] > 0 &&
    domain[2] <= 1 &&
    domain[3] > 0 &&
    domain[3] <= 1 &&
    domain[1] + domain[3] <= 1
  );
}

export function validCloudFormedWeights(weights: Float32Array): boolean {
  const [width, height, weatherWidth, weatherHeight] = weights;
  if (
    ![128, 256, 512, 1024].includes(width) ||
    height !== width / 2 ||
    ![weatherWidth, weatherHeight].every(
      (value) => Number.isSafeInteger(value) && value > 0,
    ) ||
    weights.length !== 4 + 9 * (width + height)
  ) {
    return false;
  }
  for (let cell = 0; cell < width + height; cell++) {
    const at = 4 + cell * 9;
    if (!Number.isSafeInteger(weights[at])) {
      return false;
    }
    let total = 0;
    for (let tap = 0; tap < 8; tap++) {
      const weight = weights[at + tap + 1];
      if (
        !Number.isFinite(weight) ||
        weight < 0 ||
        weight > 1 ||
        (weight > 0 &&
          !cloudFormedNodeCenterIsRepresentable(
            weights[at],
            tap,
            cell < width ? weatherWidth : weatherHeight,
            cell >= width,
          ))
      ) {
        return false;
      }
      total += weight;
    }
    if (Math.abs(total - 1) > 1e-6) {
      return false;
    }
  }
  return true;
}

export function cloudSpatialFormedWeights(
  width: number,
  weatherWidth: number,
  weatherHeight: number,
  equatorial: number,
  polar: number,
  domain: readonly number[],
): Float32Array | null {
  const height = width / 2,
    eta = (equatorial / polar) ** 2;
  if (
    ![128, 256, 512, 1024].includes(width) ||
    ![weatherWidth, weatherHeight].every(cloudFormedGridSizeIsRepresentable) ||
    ![equatorial, polar, eta * eta].every(
      (value) => Number.isFinite(value) && value > 0,
    ) ||
    !validCloudFormedDomain(domain) ||
    Math.ceil((weatherWidth * domain[2]) / width) + 2 > 8
  ) {
    return null;
  }
  const result = new Float32Array(4 + 9 * (width + height));
  result.set([width, height, weatherWidth, weatherHeight]);
  for (const latitude of [false, true]) {
    const count = latitude ? height : width,
      source = latitude ? weatherHeight : weatherWidth;
    const offset = 4 + (latitude ? width * 9 : 0),
      angle = Math.PI / source;
    const geographic = (fraction: number): number => {
      const radial = Math.PI * (0.5 - fraction);
      return Math.atan2(eta * Math.sin(radial), Math.cos(radial));
    };
    const cdf = (phi: number): number =>
      Math.sin(phi) / Math.hypot(eta * Math.cos(phi), Math.sin(phi));
    const primitive = (phi: number): number => {
      if (eta === 1) {
        return -Math.cos(phi);
      }
      const root = Math.sqrt(Math.abs(eta * eta - 1));
      return eta > 1
        ? -Math.asinh(root * Math.cos(phi)) / root
        : -Math.asin(root * Math.cos(phi)) / root;
    };
    for (let cell = 0; cell < count; cell++) {
      const start = domain[latitude ? 1 : 0],
        span = domain[latitude ? 3 : 2];
      const firstFraction = start + (cell / count) * span,
        lastFraction = start + ((cell + 1) / count) * span;
      const low = latitude
        ? (0.5 - geographic(firstFraction) / Math.PI) * source - 0.5
        : firstFraction * source - 0.5;
      const high = latitude
        ? (0.5 - geographic(lastFraction) / Math.PI) * source - 0.5
        : lastFraction * source - 0.5;
      const first = Math.floor(low),
        at = offset + cell * 9;
      if (Math.ceil(high) - first + 1 > 8) {
        return null;
      }
      if (Math.fround(first) !== first) {
        return null;
      }
      result[at] = first;
      let total = 0;
      for (let tap = 0; tap < 8; tap++) {
        const node = first + tap;
        let value = 0;
        for (const slope of [1, -1]) {
          const left = Math.max(low, slope > 0 ? node - 1 : node);
          const right = Math.min(high, slope > 0 ? node : node + 1);
          if (right <= left) {
            continue;
          }
          if (latitude) {
            const north = Math.PI / 2 - (left + 0.5) * angle,
              south = Math.PI / 2 - (right + 0.5) * angle;
            value +=
              (1 - Math.abs(left - node)) * cdf(north) -
              (1 - Math.abs(right - node)) * cdf(south) +
              (slope / angle) * (primitive(north) - primitive(south));
          } else {
            value +=
              (1 - Math.abs((left + right) * 0.5 - node)) * (right - left);
          }
        }
        value = Math.max(value, 0);
        result[at + tap + 1] = value;
        total += value;
      }
      if (!(total > 0) || !Number.isFinite(total)) {
        return null;
      }
      for (let tap = 0; tap < 8; tap++) {
        result[at + tap + 1] /= total;
        if (
          result[at + tap + 1] > 0 &&
          !cloudFormedNodeCenterIsRepresentable(first, tap, source, latitude)
        ) {
          return null;
        }
      }
    }
  }
  return result;
}
