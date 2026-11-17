import {
  cloudSpatialWeatherTapRectangles,
  type CloudSpatialWeatherEnclosure,
} from "../../Scene/Weather/CloudSpatialPageDependencies.js";
import { cloudSpatialRegionDomain } from "./WebGPUCloudSpatialProxyRegion.js";
import type { CloudSpatialProxyInputs } from "./WebGPUCloudSpatialProxyTypes.js";
import { validCloudSpatialRegionId } from "../../Scene/Weather/CloudSpatialRegion.js";

export type CloudSpatialHeightBounds = readonly [number, number];

const unitRoundoff = 2 ** -24;
const basicError = 2 * unitRoundoff;
const quotientError = 16 * unitRoundoff;
const gamma = (operations: number) =>
  (operations * basicError) / (1 - operations * basicError);

// The residual ratio is ill-conditioned for vanishingly thin shells. Account
// for axes addition, reciprocal scaling, positive dot sums and normalization
// before converting its error into an altitude interval.
export function cloudSpatialHeightFractionError(
  axes: readonly number[],
  bottom: number,
  top: number,
): number {
  const r = basicError,
    s = quotientError;
  if (
    axes.length !== 3 ||
    !Number.isFinite(bottom) ||
    !Number.isFinite(top) ||
    !(top > bottom) ||
    !axes.every((a) => Number.isFinite(a) && a > 0 && a + bottom > 0)
  ) {
    return Infinity;
  }
  const ratios = axes.map((a) => ((a + top) / (a + bottom)) ** 2);
  const normalization =
    (1 + r) ** 2 * ((1 + s) / ((1 - s) ** 2 * (1 - r) ** 1.5)) ** 2;
  const maximum = Math.max(...ratios) * normalization;
  const normError = Math.max(
    ((1 + s) ** 2 * (1 + r) ** 5) / (1 - r) ** 2 - 1,
    1 - ((1 - s) ** 2 * (1 - r) ** 5) / (1 + r) ** 2,
  );
  const epsilon = normError * maximum + r * (maximum + 1 + normError * maximum);
  const denominator =
    Math.min(...ratios.map((value) => 1 - 1 / value)) - 2 * epsilon;
  if (!(denominator * (1 - r) > 1e-7)) {
    return Infinity;
  }
  return epsilon / denominator + (s + r) / (1 - r);
}

// Constant implicit-height surfaces have these intermediate axes. The minimum
// and maximum axes-minus-radius enclose every direction without a latitude scan.
export function cloudSpatialGeometricHeightBounds(
  axes: readonly number[],
  shell: CloudSpatialHeightBounds,
  observed: CloudSpatialHeightBounds,
): CloudSpatialHeightBounds {
  if (
    observed.length !== 2 ||
    !observed.every(Number.isFinite) ||
    observed[1] <= observed[0]
  ) {
    return shell;
  }
  const [bottom, top] = shell,
    span = top - bottom;
  const error = cloudSpatialHeightFractionError(axes, bottom, top);
  if (!Number.isFinite(error)) {
    return shell;
  }
  const magnitude = Math.max(
    Math.abs(observed[0]),
    Math.abs(observed[1]),
    Math.abs(bottom),
    Math.abs(top),
    1,
  );
  const margin = span * error + (gamma(4) + gamma(12)) * magnitude;
  const low = Math.max(0, Math.min(1, (observed[0] - margin - bottom) / span));
  const high = Math.max(
    low,
    Math.min(1, (observed[1] + margin - bottom) / span),
  );
  const height = (axis: number, fraction: number) =>
    1 /
      Math.sqrt(
        (1 - fraction) / (axis + bottom) ** 2 + fraction / (axis + top) ** 2,
      ) -
    axis;
  const axisUlp =
    2 ** (Math.floor(Math.log2(Math.max(...axes.map((a) => a + top)))) - 23);
  const heightUlp = 2 ** (Math.floor(Math.log2(magnitude)) - 23);
  const quantum = 2 ** Math.max(0, Math.ceil(Math.log2(axisUlp + heightUlp)));
  return Object.freeze([
    Math.max(
      bottom,
      (Math.floor(Math.min(...axes.map((a) => height(a, low))) / quantum) - 1) *
        quantum,
    ),
    Math.min(
      top,
      (Math.ceil(Math.max(...axes.map((a) => height(a, high))) / quantum) + 1) *
        quantum,
    ),
  ]);
}

export function cloudSpatialHeightWeatherEnclosure(
  data: Float32Array,
  domain: readonly number[],
): CloudSpatialWeatherEnclosure {
  if (
    data.length !== 196 ||
    !data.every(Number.isFinite) ||
    domain.length !== 4 ||
    !domain.every(Number.isFinite) ||
    domain[0] < 0 ||
    domain[0] >= 1 ||
    domain[1] < 0 ||
    domain[2] <= 0 ||
    domain[2] > 1 ||
    domain[3] <= 0 ||
    domain[1] + domain[3] > 1 ||
    Math.abs(data[70]) <= 1e-8 ||
    Math.abs(data[71]) <= 1e-8
  ) {
    return Object.freeze({
      angularError: Infinity,
      uvError: Object.freeze([Infinity, Infinity] as const),
    });
  }
  const latitude = Math.min(
    Math.PI / 2,
    Math.max(Math.abs(0.5 - domain[1]), Math.abs(0.5 - domain[1] - domain[3])) *
      Math.PI,
  );
  // Include trigonometric, normalization and weather-coordinate errors before
  // converting the geographic interval into discrete bilinear tap rectangles.
  const sineError = 2 ** -11 + gamma(32) + 4 * quotientError;
  const sine = Math.sin(latitude);
  const latitudeError =
    Math.max(
      Math.asin(Math.min(1, sine + sineError)) - latitude,
      latitude - Math.asin(Math.max(-1, sine - sineError)),
    ) -
    0.5 * Math.log(1 - Math.SQRT2 * 2 ** -11) +
    6.81e-5;
  const longitudeError =
    Math.asin((Math.SQRT2 * 2 ** -11) / (1 - Math.SQRT2 * 2 ** -11)) +
    4096 * 2 ** -22 +
    gamma(16);
  const coordinateError = (axis: number) => {
    const magnitude =
      (Math.PI + Math.abs(data[68 + axis])) / Math.abs(data[70 + axis]);
    return (
      (basicError + quotientError + basicError * quotientError) * magnitude +
      basicError * (1 + magnitude)
    );
  };
  return Object.freeze({
    angularError: Math.max(latitudeError, longitudeError),
    uvError: Object.freeze([coordinateError(0), coordinateError(1)] as const),
  });
}

export function cloudSpatialProxyHeightBounds(
  inputs: CloudSpatialProxyInputs,
  data: Float32Array,
  regionId: number,
  transition: boolean,
): CloudSpatialHeightBounds {
  const populations = inputs.populations;
  const shells: CloudSpatialHeightBounds[] = populations
    ? [0, 1, 2].map((i) => [data[114 + i * 2], data[115 + i * 2]] as const)
    : [inputs.vertical ? [data[114], data[115]] : [data[40], data[41]]];
  const active = shells.filter(
    ([low, high]) => Number.isFinite(low) && high > low,
  );
  const fallback: CloudSpatialHeightBounds =
    active.length === shells.length && active.length
      ? Object.freeze([
          Math.min(...active.map((b) => b[0])),
          Math.max(...active.map((b) => b[1])),
        ])
      : Object.freeze([-Infinity, Infinity]);
  const size = inputs.publication;
  if (
    data.length !== 196 ||
    !data.every(Number.isFinite) ||
    active.length !== shells.length ||
    !validCloudSpatialRegionId(regionId) ||
    (transition && !inputs.previousPublication) ||
    !active.length ||
    !size ||
    !(size.width > 0 && size.height > 0) ||
    data[64] <= 0.5 ||
    inputs.vertical !== true ||
    data.slice(68, 72).some((v) => !Number.isFinite(v)) ||
    Math.abs(data[70]) <= 1e-8 ||
    Math.abs(data[71]) <= 1e-8 ||
    !(data[42] > 0 && data[62] > 0)
  ) {
    return fallback;
  }
  const domain = cloudSpatialRegionDomain(regionId);
  const enclosure = cloudSpatialHeightWeatherEnclosure(data, domain);
  const boxes = cloudSpatialWeatherTapRectangles(
    size.width,
    size.height,
    Array.from(data.slice(68, 72)),
    domain,
    enclosure.angularError,
    enclosure.uvError,
  );
  const planeBytes = size.width * size.height * 4;
  const sources = [
    inputs.publication,
    ...(transition && inputs.previousPublication
      ? [inputs.previousPublication]
      : []),
  ];
  if (
    sources.some(
      (source) => source.width !== size.width || source.height !== size.height,
    )
  ) {
    return fallback;
  }
  let minimum = Infinity,
    maximum = -Infinity;
  for (let population = 0; population < shells.length; population++) {
    const shell = shells[population];
    if (!(shell[1] > shell[0])) {
      continue;
    }
    let low = Infinity,
      high = -Infinity,
      complete = true;
    for (const source of sources) {
      const bytes = populations ? source.layers?.bytes : source.vertical?.bytes;
      if (!bytes || bytes.length !== planeBytes * (populations ? 9 : 1)) {
        complete = false;
        break;
      }
      for (const box of boxes) {
        const start = box.all ? 0 : box.x0,
          end = box.all ? size.width - 1 : box.x1;
        for (let y = box.y0; y <= box.y1 && complete; y++) {
          for (let x = start; x <= end; x++) {
            const index =
              (y * size.width +
                (((x % size.width) + size.width) % size.width)) *
              4;
            const offset =
              index + (populations ? (population * 3 + 1) * planeBytes : 0);
            const base = (bytes[offset] + bytes[offset + 1] * 256) * 0.5;
            const top = (bytes[offset + 2] + bytes[offset + 3] * 256) * 0.5;
            if (
              !(top >= base + 1) ||
              (populations &&
                bytes[index + (population * 3 + 2) * planeBytes + 1] !== 255)
            ) {
              complete = false;
              break;
            }
            low = Math.min(low, base);
            high = Math.max(high, top);
          }
        }
        if (!complete) {
          break;
        }
      }
      if (!complete) {
        break;
      }
    }
    const bounds =
      complete && Number.isFinite(low) && high > low
        ? cloudSpatialGeometricHeightBounds(
            [data[42], data[42], data[62]],
            shell,
            [low, high],
          )
        : shell;
    minimum = Math.min(minimum, bounds[0]);
    maximum = Math.max(maximum, bounds[1]);
  }
  return Number.isFinite(minimum) && maximum > minimum
    ? Object.freeze([minimum, maximum])
    : fallback;
}
